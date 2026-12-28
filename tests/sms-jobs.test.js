'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { Trip, Booking, SmsLog } = require('../src/models');
const { seedDatabase } = require('../scripts/seed');
const { createHoldOrReservation } = require('../src/services/booking.service');
const {
  setPaystackClient,
  initializePaystackPayment,
  verifyPaystackPayment,
} = require('../src/services/payment.service');
const {
  setSmsProvider,
  sendSms,
  retryFailedSms,
} = require('../src/services/sms/sms.service');
const { ArkeselSmsProvider } = require('../src/services/sms/arkesel.provider');
const {
  sendExpiringReservationWarnings,
  sendTripDepartureReminders,
  notifyTripScheduleChange,
  sendBulkTripSms,
} = require('../src/services/notification.service');
const { runSchedulerTick } = require('../src/jobs/scheduler');

describe('Phase 5: SMS Provider, Retries & Scheduled Jobs', () => {
  before(async () => {
    await startTestDb();
  });

  after(async () => {
    setSmsProvider(null);
    setPaystackClient(null);
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    setSmsProvider(null);
  });

  it('calls Arkesel v2 API with documented headers, body shape, and sandbox flag', async () => {
    const origFetch = global.fetch;
    let captured = null;
    global.fetch = async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'success', data: { id: 'ark_123', credits_used: 1 } }),
      };
    };

    try {
      const provider = new ArkeselSmsProvider({ apiKey: 'test-key-xyz', sandbox: true });
      const res = await provider.send({
        to: '+233596011955',
        sender: 'ApexTransit',
        message: 'Hello Apex!',
      });
      assert.equal(res.success, true);
      assert.equal(res.messageId, 'ark_123');
      assert.equal(res.status, 'simulated');
      assert.equal(captured.url, 'https://sms.arkesel.com/api/v2/sms/send');
      assert.equal(captured.init.headers['api-key'], 'test-key-xyz');
      assert.equal(captured.body.sender, 'ApexTransit');
      assert.deepEqual(captured.body.recipients, ['+233596011955']);
      assert.equal(captured.body.sandbox, true);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('retries failed SMS messages with exponential backoff and prevents duplicates', async () => {
    let attempts = 0;
    setSmsProvider({
      name: 'arkesel',
      async send() {
        attempts += 1;
        if (attempts === 1) throw new Error('Temporary gateway outage');
        return { success: true, messageId: 'ok_after_retry', status: 'sent' };
      },
    });

    const first = await sendSms({
      idempotencyKey: 'retry-test-1',
      type: 'admin_bulk',
      to: '+233596011955',
      message: 'Retry me',
    });
    assert.equal(first.log.status, 'failed');
    assert.ok(first.log.nextRetryAt);

    // Duplicate key must NOT send again
    const dup = await sendSms({
      idempotencyKey: 'retry-test-1',
      type: 'admin_bulk',
      to: '+233596011955',
      message: 'Retry me',
    });
    assert.equal(dup.duplicate, true);
    assert.equal(attempts, 1);

    // Advance past nextRetryAt and run retry worker
    const later = new Date(first.log.nextRetryAt.getTime() + 1000);
    const retryRes = await retryFailedSms({ now: later });
    assert.equal(retryRes.retried, 1);
    assert.equal(retryRes.succeeded, 1);

    const updated = await SmsLog.findOne({ idempotencyKey: 'retry-test-1' });
    assert.equal(updated.status, 'sent');
    assert.equal(updated.attempts, 2);
  });

  it('sends 3h warning, 24h & 2h reminders, schedule change, and bulk SMS without duplicates', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const now = new Date();

    // Set trip 20h from now so it matches 24h reminder window
    trip.departureAt = new Date(now.getTime() + 20 * 60 * 60 * 1000);
    trip.bookingClosesAt = new Date(trip.departureAt.getTime() - 30 * 60 * 1000);
    trip.seatSelectionCutoffAt = new Date(trip.departureAt.getTime() - 120 * 60 * 1000);
    await trip.save();

    // 1 reserved booking expiring in 2 hours (should receive 3h warning)
    const rsv = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Reserved Student',
      phoneE164: '+233240000100',
      seatCount: 1,
      bookingType: 'reservation',
      now,
      notify: true,
    });
    await Booking.updateOne(
      { _id: rsv.booking._id },
      { $set: { holdExpiresAt: new Date(now.getTime() + 2 * 60 * 60 * 1000) } }
    );

    // 1 paid booking (should receive 24h and later 2h reminders)
    setPaystackClient({
      async initializeTransaction(p) {
        return { authorization_url: 'https://checkout.paystack.com/x', access_code: 'ac', reference: p.reference };
      },
      async verifyTransaction(ref) {
        return { id: 777, reference: ref, status: 'success', amount: trip.farePesewas, currency: 'GHS', channel: 'mobile_money' };
      },
    });
    const paidHold = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['china-mall']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Paid Student',
      phoneE164: '+233240000200',
      seatCount: 1,
      bookingType: 'pay_now',
      now,
      notify: false,
    });
    const init = await initializePaystackPayment({ accessToken: paidHold.accessToken, now });
    await verifyPaystackPayment(init.reference);

    // Run scheduler tick twice -> must send warning + 24h reminder strictly once each
    await runSchedulerTick({ now });
    await runSchedulerTick({ now });

    assert.equal(await SmsLog.countDocuments({ type: 'reservation_expiring_3h' }), 1);
    assert.equal(await SmsLog.countDocuments({ type: 'trip_reminder_24h' }), 1);

    // Advance to 1.5h before departure -> sends 2h reminder strictly once
    const beforeDep = new Date(trip.departureAt.getTime() - 90 * 60 * 1000);
    await sendTripDepartureReminders({ now: beforeDep });
    await sendTripDepartureReminders({ now: beforeDep });
    assert.equal(await SmsLog.countDocuments({ type: 'trip_reminder_2h' }), 1);

    // Schedule change & bulk SMS
    const chg = await notifyTripScheduleChange({
      tripId: trip._id,
      eventId: 'delay-1',
      customMessage: 'Departure moved by 30 minutes.',
    });
    assert.equal(chg.sent, 2); // Both paid + reserved

    const bulk = await sendBulkTripSms({
      tripId: trip._id,
      batchId: 'batch-1',
      message: 'Please arrive 30 minutes early with your luggage.',
      audience: 'paid',
    });
    assert.equal(bulk.sent, 1);

    // Calling warning helper again returns 0
    const warnAgain = await sendExpiringReservationWarnings({ now });
    assert.equal(warnAgain.sent, 0);
  });
});
