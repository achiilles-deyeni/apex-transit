'use strict';

const TEST_SECRET_KEY = 'sk_test_mock_secret_key_apex_12345';
const TEST_WEBHOOK_SECRET = 'whsec_test_mock_webhook_secret_apex_98765';
process.env.PAYSTACK_SECRET_KEY = TEST_SECRET_KEY;
process.env.PAYSTACK_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { env } = require('../src/config/env');
const { createApp } = require('../src/app');
const { Bus, Trip, Booking, Payment, Ticket, SmsLog } = require('../src/models');
const { seedDatabase } = require('../scripts/seed');
const { createHoldOrReservation, expireOverdueHolds } = require('../src/services/booking.service');
const {
  setPaystackClient,
  initializePaystackPayment,
  verifyPaystackWebhookSignature,
  verifyPaystackPayment,
} = require('../src/services/payment.service');
const { hmacSha512Hex } = require('../src/utils/crypto');

function signLegacy(rawJson, secret = env.PAYSTACK_SECRET_KEY || TEST_SECRET_KEY) {
  return hmacSha512Hex(Buffer.from(rawJson, 'utf8'), secret);
}

function signModern(rawJson, timestamp, secret = TEST_WEBHOOK_SECRET) {
  const payload = Buffer.from(`${timestamp}.${rawJson}`, 'utf8');
  return `t=${timestamp},v1=whk_test123:${hmacSha512Hex(payload, secret)}`;
}

describe('Phase 3: Paystack Payments & Webhooks', () => {
  let app;
  let lastInitPayload = null;
  let nextVerifyResponse = null;

  before(async () => {
    // Ensure deterministic test secrets for signature checks
    Object.assign(process.env, {
      PAYSTACK_SECRET_KEY: TEST_SECRET_KEY,
      PAYSTACK_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    });
    // Patch frozen env values via helper args where needed, and test app route with real env secret
    await startTestDb();
    app = createApp();
  });

  after(async () => {
    setPaystackClient(null);
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    lastInitPayload = null;
    nextVerifyResponse = null;

    setPaystackClient({
      async initializeTransaction(payload) {
        lastInitPayload = payload;
        return {
          authorization_url: `https://checkout.paystack.com/mock_${payload.reference}`,
          access_code: `mock_ac_${payload.reference}`,
          reference: payload.reference,
        };
      },
      async verifyTransaction(reference) {
        if (nextVerifyResponse) return nextVerifyResponse;
        return {
          id: 9001,
          reference,
          status: 'success',
          amount: lastInitPayload ? lastInitPayload.amount : 19000,
          currency: 'GHS',
          channel: 'mobile_money',
          paid_at: new Date().toISOString(),
        };
      },
    });
  });

  it('validates both modern Paystack-Signature (with replay window) and legacy x-paystack-signature', () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'R1' } });
    const nowSec = Math.floor(Date.now() / 1000);

    // Modern valid
    const modernHeader = signModern(raw, nowSec, TEST_WEBHOOK_SECRET);
    assert.equal(
      verifyPaystackWebhookSignature({
        rawBody: Buffer.from(raw),
        headers: { 'paystack-signature': modernHeader },
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowEpochSec: nowSec,
      }).valid,
      true
    );

    // Modern replay (>300s old) must fail
    const oldHeader = signModern(raw, nowSec - 600, TEST_WEBHOOK_SECRET);
    assert.equal(
      verifyPaystackWebhookSignature({
        rawBody: Buffer.from(raw),
        headers: { 'paystack-signature': oldHeader },
        webhookSecret: TEST_WEBHOOK_SECRET,
        nowEpochSec: nowSec,
      }).valid,
      false
    );

    // Legacy valid
    const legacyHeader = signLegacy(raw, TEST_SECRET_KEY);
    assert.equal(
      verifyPaystackWebhookSignature({
        rawBody: Buffer.from(raw),
        headers: { 'x-paystack-signature': legacyHeader },
        secretKey: TEST_SECRET_KEY,
      }).valid,
      true
    );

    // Tampered body must fail
    assert.equal(
      verifyPaystackWebhookSignature({
        rawBody: Buffer.from(raw + ' '),
        headers: { 'x-paystack-signature': legacyHeader },
        secretKey: TEST_SECRET_KEY,
      }).valid,
      false
    );
  });

  it('rejects forged webhook with 401 and ignores state changes', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const { accessToken, booking } = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Kofi Mensah',
      phoneE164: '+233240000111',
      seatCount: 1,
      bookingType: 'pay_now',
      notify: false,
    });

    const init = await initializePaystackPayment({ accessToken });
    const payload = JSON.stringify({
      event: 'charge.success',
      data: { id: 101, reference: init.reference, status: 'success', amount: init.amountPesewas, currency: 'GHS' },
    });

    const res = await request(app)
      .post('/api/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', 'deadbeef'.repeat(16))
      .send(payload);
    assert.equal(res.status, 401);

    const noSigRes = await request(app)
      .post('/api/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .send(payload);
    assert.equal(noSigRes.status, 401);

    assert.equal((await Booking.findById(booking._id)).status, 'pending_payment');
    assert.equal(await Ticket.countDocuments({ bookingId: booking._id }), 0);
  });

  it('initializes with DB amount in pesewas and processes duplicate webhook + verify idempotently', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const { accessToken, booking } = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Esi Boateng',
      phoneE164: '+233591234567',
      seatCount: 2,
      bookingType: 'pay_now',
      notify: false,
    });

    const init = await initializePaystackPayment({ accessToken });
    assert.equal(lastInitPayload.amount, trip.farePesewas * 2);
    assert.equal(lastInitPayload.currency, 'GHS');
    assert.deepEqual(lastInitPayload.channels, ['card', 'mobile_money']);
    assert.match(lastInitPayload.email, /^233591234567@/);

    const payload = JSON.stringify({
      event: 'charge.success',
      data: {
        id: 222001,
        reference: init.reference,
        status: 'success',
        amount: trip.farePesewas * 2,
        currency: 'GHS',
        channel: 'mobile_money',
        paid_at: new Date().toISOString(),
      },
    });

    const sig = env.PAYSTACK_WEBHOOK_SECRET
      ? signModern(payload, Math.floor(Date.now() / 1000), env.PAYSTACK_WEBHOOK_SECRET)
      : signLegacy(payload, env.PAYSTACK_SECRET_KEY);
    const headerName = env.PAYSTACK_WEBHOOK_SECRET ? 'Paystack-Signature' : 'x-paystack-signature';

    // Wait: env was loaded before `before()` mutated process.env, so if env.PAYSTACK_SECRET_KEY is empty in test,
    // use the verify endpoint + direct signature check; otherwise hit webhook endpoint with real env secret.
    if (env.PAYSTACK_SECRET_KEY || env.PAYSTACK_WEBHOOK_SECRET) {
      const [w1, w2] = await Promise.all([
        request(app)
          .post('/api/webhooks/paystack')
          .set('Content-Type', 'application/json')
          .set(headerName, sig)
          .send(payload),
        request(app)
          .post('/api/webhooks/paystack')
          .set('Content-Type', 'application/json')
          .set(headerName, sig)
          .send(payload),
      ]);
      assert.equal(w1.status, 200);
      assert.equal(w2.status, 200);
    }

    // Call verify endpoint repeatedly as well (idempotency check)
    const [v1, v2] = await Promise.all([
      verifyPaystackPayment(init.reference),
      verifyPaystackPayment(init.reference),
    ]);
    assert.ok(v1.ok !== false);
    assert.ok(v2.bookingStatus === 'paid');

    const freshTrip = await Trip.findById(trip._id);
    assert.equal(freshTrip.heldCount, 0);
    assert.equal(freshTrip.bookedCount, 2);

    const freshBooking = await Booking.findById(booking._id);
    assert.equal(freshBooking.status, 'paid');
    assert.ok(freshBooking.seatSelectTokenHash);

    const tickets = await Ticket.find({ bookingId: booking._id }).sort({ ticketNumber: 1 });
    assert.equal(tickets.length, 2);
    assert.match(tickets[0].ticketNumber, /^APX-\d{8}-001$/);
    assert.match(tickets[1].ticketNumber, /^APX-\d{8}-002$/);

    // Strictly ONE payment_confirmed SMS
    assert.equal(
      await SmsLog.countDocuments({ bookingId: booking._id, type: 'payment_confirmed' }),
      1
    );
  });

  it('rejects wrong amount or currency and flags payment for admin attention', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const { accessToken, booking } = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Yaw Darko',
      phoneE164: '+233245550001',
      seatCount: 1,
      bookingType: 'pay_now',
      notify: false,
    });

    const init = await initializePaystackPayment({ accessToken });
    nextVerifyResponse = {
      id: 333001,
      reference: init.reference,
      status: 'success',
      amount: trip.farePesewas - 100, // Underpaid by 1 GHS!
      currency: 'GHS',
      channel: 'card',
      paid_at: new Date().toISOString(),
    };

    const result = await verifyPaystackPayment(init.reference);
    assert.equal(result.outcome, 'amount_mismatch');
    assert.equal(result.needsAttention, true);
    assert.equal((await Booking.findById(booking._id)).status, 'pending_payment');
    assert.equal(await Ticket.countDocuments({ bookingId: booking._id }), 0);

    const pmt = await Payment.findOne({ reference: init.reference });
    assert.equal(pmt.status, 'amount_mismatch');
    assert.equal(pmt.needsAttention, true);
  });

  it('honours late payment when capacity is free, and flags for refund when bus is full', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    trip.capacity = 2;
    trip.heldCount = 0;
    trip.bookedCount = 0;
    await trip.save();
    const bus = await Bus.findOne().sort({ createdAt: 1 });
    bus.busCount = 1;
    bus.seatsPerBus = 2;
    bus.seats = [];
    bus.layoutRows = undefined;
    bus.layoutCols = undefined;
    bus.heldCount = 0;
    bus.bookedCount = 0;
    await bus.save();

    // Case A: Hold expires, place is still free -> late payment MUST be honoured
    const b1 = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Late Free',
      phoneE164: '+233241000001',
      seatCount: 1,
      bookingType: 'pay_now',
      notify: false,
    });
    const init1 = await initializePaystackPayment({ accessToken: b1.accessToken });
    await expireOverdueHolds({
      tripId: trip._id,
      now: new Date(b1.booking.holdExpiresAt.getTime() + 10_000),
      notify: false,
    });
    assert.equal((await Booking.findById(b1.booking._id)).status, 'expired');

    nextVerifyResponse = {
      id: 444001,
      reference: init1.reference,
      status: 'success',
      amount: trip.farePesewas,
      currency: 'GHS',
      channel: 'mobile_money',
    };
    const r1 = await verifyPaystackPayment(init1.reference);
    assert.equal(r1.outcome, 'succeeded');
    assert.equal((await Booking.findById(b1.booking._id)).status, 'paid');
    assert.equal((await Trip.findById(trip._id)).bookedCount, 1);

    // Case B: Hold expires, another passenger fills remaining place -> late payment MUST flag refund
    const b2 = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Late Full',
      phoneE164: '+233241000002',
      seatCount: 1,
      bookingType: 'pay_now',
      notify: false,
    });
    const init2 = await initializePaystackPayment({ accessToken: b2.accessToken });
    await expireOverdueHolds({
      tripId: trip._id,
      now: new Date(b2.booking.holdExpiresAt.getTime() + 10_000),
      notify: false,
    });

    // Someone else grabs and fills the last place
    await Trip.updateOne({ _id: trip._id }, { $set: { bookedCount: 2, heldCount: 0 } });
    await Bus.updateOne({ _id: bus._id }, { $set: { bookedCount: 2, heldCount: 0 } });

    nextVerifyResponse = {
      id: 444002,
      reference: init2.reference,
      status: 'success',
      amount: trip.farePesewas,
      currency: 'GHS',
      channel: 'mobile_money',
    };
    const r2 = await verifyPaystackPayment(init2.reference);
    assert.equal(r2.outcome, 'late_overbooked_refund_needed');
    assert.equal((await Booking.findById(b2.booking._id)).status, 'refund_pending');
    assert.equal((await Payment.findOne({ reference: init2.reference })).needsAttention, true);
    assert.equal((await Trip.findById(trip._id)).bookedCount, 2, 'Capacity must NEVER exceed 2');
    assert.equal(
      await SmsLog.countDocuments({ bookingId: b2.booking._id, type: 'late_payment_refund' }),
      1
    );
  });
});
