'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { createApp } = require('../src/app');
const { Trip, Booking, Ticket, SmsLog } = require('../src/models');
const { seedDatabase } = require('../scripts/seed');
const { createHoldOrReservation } = require('../src/services/booking.service');
const {
  setPaystackClient,
  initializePaystackPayment,
  verifyPaystackPayment,
} = require('../src/services/payment.service');
const {
  getSeatMapForToken,
  assignSeatsByToken,
  autoAssignSeatsPastCutoff,
} = require('../src/services/seat.service');
const {
  hasEmbeddedCediFonts,
  getTicketDataByViewToken,
  generateTicketPdfBuffer,
} = require('../src/services/ticket.service');

async function createPaidBooking({ trip, pickupId, dropoffId, name, phone, seatCount = 1 }) {
  const { accessToken, booking } = await createHoldOrReservation({
    tripId: trip._id,
    pickupStopId: pickupId,
    dropoffStopId: dropoffId,
    contactName: name,
    phoneE164: phone,
    seatCount,
    bookingType: 'pay_now',
    notify: false,
  });

  setPaystackClient({
    async initializeTransaction(payload) {
      return {
        authorization_url: `https://checkout.paystack.com/${payload.reference}`,
        access_code: 'ac_test',
        reference: payload.reference,
      };
    },
    async verifyTransaction(reference) {
      return {
        id: Math.floor(Math.random() * 1_000_000),
        reference,
        status: 'success',
        amount: trip.farePesewas * seatCount,
        currency: 'GHS',
        channel: 'mobile_money',
      };
    },
  });

  const init = await initializePaystackPayment({ accessToken });
  const verified = await verifyPaystackPayment(init.reference);
  const tickets = await Ticket.find({ bookingId: booking._id }).sort({ ticketNumber: 1 });
  return {
    accessToken,
    seatSelectToken: verified.seatSelectToken,
    booking: await Booking.findById(booking._id),
    tickets,
  };
}

describe('Phase 4: Seat Selection, Auto-Assign & Tickets', () => {
  let app;

  before(async () => {
    await startTestDb();
    app = createApp();
  });

  after(async () => {
    setPaystackClient(null);
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  it('bundles Noto Sans TTF fonts for cedi glyph support', () => {
    assert.equal(hasEmbeddedCediFonts(), true);
  });

  it('blocks seat map access before payment is confirmed', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const { accessToken } = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Unpaid User',
      phoneE164: '+233240009999',
      seatCount: 1,
      bookingType: 'reservation',
      notify: false,
    });

    await assert.rejects(
      () => getSeatMapForToken(accessToken),
      (err) => err.code === 'PAYMENT_REQUIRED' && err.statusCode === 403
    );
  });

  it('allows only one passenger when two race for the same seat simultaneously', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    const p1 = await createPaidBooking({
      trip,
      pickupId: stopBySlug['tema']._id,
      dropoffId: stopBySlug['umat']._id,
      name: 'Ama Race',
      phone: '+233241001001',
    });
    const p2 = await createPaidBooking({
      trip,
      pickupId: stopBySlug['china-mall']._id,
      dropoffId: stopBySlug['umat']._id,
      name: 'Kofi Race',
      phone: '+233241001002',
    });

    const outcomes = await Promise.allSettled([
      assignSeatsByToken({
        rawToken: p1.seatSelectToken,
        selections: [{ ticketId: String(p1.tickets[0]._id), seatLabel: '7' }],
        notify: false,
      }),
      assignSeatsByToken({
        rawToken: p2.seatSelectToken,
        selections: [{ ticketId: String(p2.tickets[0]._id), seatLabel: '7' }],
        notify: false,
      }),
    ]);

    const ok = outcomes.filter((o) => o.status === 'fulfilled');
    const failed = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(ok.length, 1, 'Strictly 1 passenger may win seat 7');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason.code, 'SEAT_TAKEN');
    assert.equal(failed[0].reason.statusCode, 409);

    assert.equal(await Ticket.countDocuments({ tripId: trip._id, seatLabel: '7', status: 'active' }), 1);
  });

  it('rolls back entire multi-seat pick if one of the chosen seats conflicts', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    const solo = await createPaidBooking({
      trip,
      pickupId: stopBySlug['tema']._id,
      dropoffId: stopBySlug['umat']._id,
      name: 'Solo Rider',
      phone: '+233241002001',
      seatCount: 1,
    });
    await assignSeatsByToken({
      rawToken: solo.seatSelectToken,
      selections: [{ ticketId: String(solo.tickets[0]._id), seatLabel: '10' }],
      notify: false,
    });

    const group = await createPaidBooking({
      trip,
      pickupId: stopBySlug['tema']._id,
      dropoffId: stopBySlug['umat']._id,
      name: 'Group Leader',
      phone: '+233241002002',
      seatCount: 2,
    });

    await assert.rejects(
      () =>
        assignSeatsByToken({
          rawToken: group.seatSelectToken,
          selections: [
            { ticketId: String(group.tickets[0]._id), seatLabel: '9', passengerName: 'Member One' },
            { ticketId: String(group.tickets[1]._id), seatLabel: '10', passengerName: 'Member Two' },
          ],
          notify: false,
        }),
      (err) => err.code === 'SEAT_TAKEN'
    );

    // Seat 9 must NOT have been partially assigned because the transaction rolled back
    const groupTickets = await Ticket.find({ bookingId: group.booking._id });
    assert.ok(groupTickets.every((t) => t.seatLabel === null));
  });

  it('auto-assigns seats after cutoff and sends ticket SMS', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const now = new Date();
    trip.departureAt = new Date(now.getTime() + 60 * 60 * 1000);
    trip.seatSelectionCutoffAt = new Date(now.getTime() - 60_000);
    await trip.save();

    const p = await createPaidBooking({
      trip,
      pickupId: stopBySlug['tema']._id,
      dropoffId: stopBySlug['umat']._id,
      name: 'Late Seat Picker',
      phone: '+233249998887',
      seatCount: 2,
    });

    const res = await autoAssignSeatsPastCutoff({ now, notify: true });
    assert.equal(res.assignedCount, 2);

    const updated = await Ticket.find({ bookingId: p.booking._id }).sort({ seatLabel: 1 });
    assert.ok(updated.every((t) => Boolean(t.seatLabel) && t.seatAssignedBy === 'auto'));
    assert.notEqual(updated[0].seatLabel, updated[1].seatLabel);
    assert.equal(
      await SmsLog.countDocuments({ bookingId: p.booking._id, type: 'ticket_issued' }),
      1
    );
  });

  it('renders PII-free QR ticket view and downloadable PDF, plus public pages smoke test', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    const p = await createPaidBooking({
      trip,
      pickupId: stopBySlug['accra-mall']._id,
      dropoffId: stopBySlug['umat']._id,
      name: 'Afia Serwaa',
      phone: '+233558881111',
      seatCount: 1,
    });

    const assigned = await assignSeatsByToken({
      rawToken: p.seatSelectToken,
      selections: [{ ticketId: String(p.tickets[0]._id), seatLabel: '3', passengerName: 'Afia Serwaa' }],
      notify: true,
    });

    const viewToken = assigned.tickets[0].viewToken;
    const ticketData = await getTicketDataByViewToken(viewToken);

    // Ensure QR payload contains NO personal data
    const [encodedPayload] = ticketData.qrToken.split('.');
    const decodedJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    assert.ok(!decodedJson.includes('Afia'));
    assert.ok(!decodedJson.includes('558881111'));

    const pdfBuf = await generateTicketPdfBuffer(ticketData);
    assert.ok(Buffer.isBuffer(pdfBuf));
    assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.ok(pdfBuf.length > 5000);

    // Smoke test SSR routes
    const home = await request(app).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /\/images\/apex-transit-badge\.png/);

    const bookPage = await request(app).get(`/book/${trip._id}`);
    assert.equal(bookPage.status, 200);

    const lookupPage = await request(app).get('/bookings/lookup');
    assert.equal(lookupPage.status, 200);

    const seatPage = await request(app).get(`/seats/${p.seatSelectToken}`);
    assert.equal(seatPage.status, 200);

    const ticketPage = await request(app).get(`/tickets/${viewToken}`);
    assert.equal(ticketPage.status, 200);
    assert.match(ticketPage.text, /AFIA SERWAA/);

    const pdfRes = await request(app).get(`/tickets/${viewToken}/pdf`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers['content-type'], 'application/pdf');
  });
});
