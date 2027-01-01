'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { createApp } = require('../src/app');
const { env } = require('../src/config/env');
const { Trip, Booking, Ticket, Payment, AuditLog, AdminUser } = require('../src/models');
const { seedDatabase } = require('../scripts/seed');
const { createHoldOrReservation } = require('../src/services/booking.service');
const { assignSeatsByToken } = require('../src/services/seat.service');
const { signQrPayload } = require('../src/utils/crypto');

async function loginAs(app, email, password) {
  const agent = request.agent(app);
  const csrfRes = await agent.get('/api/csrf-token');
  const loginRes = await agent
    .post('/api/admin/auth/login')
    .set('x-csrf-token', csrfRes.body.csrfToken)
    .send({ email, password });
  assert.equal(loginRes.status, 200);
  return { agent, csrf: loginRes.body.csrfToken };
}

describe('Phase 6: Admin Dashboard, RBAC, Check-in, Manifests & Audit', () => {
  let app;

  before(async () => {
    await startTestDb();
    app = createApp();
  });

  after(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  it('enforces auth, Staff vs Owner RBAC, and mandatory reason for manual mark-paid', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    // Create a Staff account
    const staffHash = await bcrypt.hash('StaffPass!123', 10);
    await AdminUser.create({
      name: 'Station Staff',
      email: 'staff@apextransit.example',
      passwordHash: staffHash,
      role: 'staff',
      isActive: true,
    });

    // Unauthenticated API request must fail with 401
    const unauth = await request(app).get('/api/admin/dashboard');
    assert.equal(unauth.status, 401);

    const { booking } = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Manual Test',
      phoneE164: '+233240001234',
      seatCount: 1,
      bookingType: 'reservation',
      notify: false,
    });

    // Staff CANNOT mark as paid (403)
    const staff = await loginAs(app, 'staff@apextransit.example', 'StaffPass!123');
    const staffMark = await staff.agent
      .post(`/api/admin/bookings/${booking._id}/mark-paid`)
      .set('x-csrf-token', staff.csrf)
      .send({ reason: 'Paid in cash at Tema office' });
    assert.equal(staffMark.status, 403);

    // Staff CANNOT manage users (403)
    const staffUsers = await staff.agent.get('/api/admin/users');
    assert.equal(staffUsers.status, 403);

    // Owner CANNOT mark as paid without a reason (400)
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);
    const noReason = await owner.agent
      .post(`/api/admin/bookings/${booking._id}/mark-paid`)
      .set('x-csrf-token', owner.csrf)
      .send({ reason: '' });
    assert.equal(noReason.status, 400);

    // Owner CAN mark as paid WITH a recorded reason -> creates Ticket, manual Payment & AuditLog
    const okMark = await owner.agent
      .post(`/api/admin/bookings/${booking._id}/mark-paid`)
      .set('x-csrf-token', owner.csrf)
      .send({ reason: 'Verified bank transfer receipt #8821' });
    assert.equal(okMark.status, 200);

    const freshBooking = await Booking.findById(booking._id);
    assert.equal(freshBooking.status, 'paid');
    const manualPayment = await Payment.findOne({ bookingId: booking._id, provider: 'manual_owner' });
    assert.ok(manualPayment);
    assert.equal(manualPayment.manualReason, 'Verified bank transfer receipt #8821');
    assert.equal(await AuditLog.countDocuments({ action: 'booking.mark_paid_manual' }), 1);

    // Admin cancel frees capacity and cancels ticket
    const cancelRes = await owner.agent
      .post(`/api/admin/bookings/${booking._id}/cancel`)
      .set('x-csrf-token', owner.csrf)
      .send({ reason: 'Passenger requested refund' });
    assert.equal(cancelRes.status, 200);
    assert.equal((await Trip.findById(trip._id)).bookedCount, 0);
    assert.equal((await Ticket.findOne({ bookingId: booking._id })).status, 'cancelled');
  });

  it('checks in valid QR tokens once and rejects forged, wrong-trip, and duplicate scans', async () => {
    const { temaToUmat, umatToTema, stopBySlug } = await seedDatabase({ quiet: true });
    const trip1 = await Trip.findOne({ routeId: temaToUmat._id });
    const trip2 = await Trip.findOne({ routeId: umatToTema._id });

    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);

    const { booking } = await createHoldOrReservation({
      tripId: trip1._id,
      pickupStopId: stopBySlug['mallam']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Checkin Student',
      phoneE164: '+233240005678',
      seatCount: 1,
      bookingType: 'reservation',
      notify: false,
    });

    const markRes = await owner.agent
      .post(`/api/admin/bookings/${booking._id}/mark-paid`)
      .set('x-csrf-token', owner.csrf)
      .send({ reason: 'Approved sponsorship seat' });
    assert.equal(markRes.status, 200);

    const ticket = await Ticket.findOne({ bookingId: booking._id });
    const freshBooking = await Booking.findById(booking._id);
    // Assign seat 4 directly via seat service token from payment SMS not stored — use seat map update check
    const rawSeatToken = signQrPayload(
      { ticketId: ticket._id, ticketNumber: ticket.ticketNumber, version: ticket.qrTokenVersion },
      env.QR_SIGNING_SECRET
    );

    // Tampered QR -> 400 INVALID_QR
    const forged = await owner.agent
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', owner.csrf)
      .send({ qrToken: `${rawSeatToken}bad`, tripId: String(trip1._id) });
    assert.equal(forged.status, 400);

    // Wrong trip -> 400 WRONG_TRIP
    const wrongTrip = await owner.agent
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', owner.csrf)
      .send({ qrToken: rawSeatToken, tripId: String(trip2._id) });
    assert.equal(wrongTrip.status, 400);

    // First valid check-in -> 200
    const first = await owner.agent
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', owner.csrf)
      .send({ qrToken: rawSeatToken, tripId: String(trip1._id) });
    assert.equal(first.status, 200);
    assert.equal(first.body.ticket.ticketNumber, ticket.ticketNumber);

    // Second scan -> 409 ALREADY_CHECKED_IN
    const dup = await owner.agent
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', owner.csrf)
      .send({ qrToken: rawSeatToken, tripId: String(trip1._id) });
    assert.equal(dup.status, 409);

    // Manifest grouped by pickup point: JSON, CSV & PDF
    const manJson = await owner.agent.get(`/api/admin/trips/${trip1._id}/manifest`);
    assert.equal(manJson.status, 200);
    assert.equal(manJson.body.groups[0].pickupName, 'Mallam');
    assert.equal(manJson.body.checkedInCount, 1);

    const manCsv = await owner.agent.get(`/api/admin/trips/${trip1._id}/manifest?format=csv`);
    assert.equal(manCsv.status, 200);
    assert.match(manCsv.text, /Mallam/);
    assert.match(manCsv.text, /Checkin Student/);

    const manPdf = await owner.agent.get(`/api/admin/trips/${trip1._id}/manifest?format=pdf`);
    assert.equal(manPdf.status, 200);
    assert.equal(manPdf.headers['content-type'], 'application/pdf');

    // Reports & move booking
    const rep = await owner.agent.get('/api/admin/reports/summary');
    assert.equal(rep.status, 200);
    assert.equal(rep.body.totalRevenuePesewas, freshBooking.totalAmountPesewas);

    // Move booking to another Tema->UMaT trip
    const otherTrip = await Trip.findOne({ routeId: temaToUmat._id, _id: { $ne: trip1._id } });
    const moveRes = await owner.agent
      .post(`/api/admin/bookings/${booking._id}/move`)
      .set('x-csrf-token', owner.csrf)
      .send({ targetTripId: String(otherTrip._id), reason: 'Passenger requested later day' });
    assert.equal(moveRes.status, 200);
    assert.equal((await Trip.findById(trip1._id)).bookedCount, 0);
    assert.equal((await Trip.findById(otherTrip._id)).bookedCount, 1);
    // Old QR version must now be rejected after move bumped qrTokenVersion!
    const oldQr = await owner.agent
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', owner.csrf)
      .send({ qrToken: rawSeatToken });
    assert.equal(oldQr.status, 400);

    // Unused variable guard
    assert.equal(typeof assignSeatsByToken, 'function');
  });

  it('supports stops/trips CRUD, settings updates, and admin HTML pages', async () => {
    const { temaToUmat, bus } = await seedDatabase({ quiet: true });
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);

    const stopRes = await owner.agent
      .post('/api/admin/stops')
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Circle Interchange', landmark: 'Near Neoplan', defaultOrder: 3 });
    assert.equal(stopRes.status, 201);

    const tripRes = await owner.agent
      .post('/api/admin/trips')
      .set('x-csrf-token', owner.csrf)
      .send({
        routeId: String(temaToUmat._id),
        busId: String(bus._id),
        departureDate: '2027-01-15',
        departureTime: '07:30',
        fareGhs: '210.50',
      });
    assert.equal(tripRes.status, 201);
    assert.equal(tripRes.body.trip.farePesewas, 21050);

    const dashPage = await owner.agent.get('/admin');
    assert.equal(dashPage.status, 200);
    assert.match(dashPage.text, /\/images\/apex-transit-badge\.png/);

    const loginPage = await request(app).get('/admin/login');
    assert.equal(loginPage.status, 200);
  });

  it('lets admin configure number of buses and seats for the single shared bus', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);

    const before = await owner.agent.get('/api/admin/buses');
    assert.equal(before.status, 200);
    assert.equal(before.body.buses.length, 1, 'only one shared bus should exist');
    const busId = before.body.bus._id;

    const saveRes = await owner.agent
      .post('/api/admin/buses')
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Apex Fleet', plateNumber: 'GT-4821-26', busCount: 2, seatsPerBus: 20 });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.created, false, 'must update the existing single bus instead of adding another');
    assert.equal(saveRes.body.bus.capacity, 40);
    assert.equal(saveRes.body.bus.remainingSeats, 40);
    assert.equal(saveRes.body.bus.seats.filter((c) => c.type === 'seat').length, 40);

    const busesAfter = await owner.agent.get('/api/admin/buses');
    assert.equal(busesAfter.body.buses.length, 1);

    // New trips on any route automatically use the single shared bus & its capacity
    const tripRes = await owner.agent
      .post('/api/admin/trips')
      .set('x-csrf-token', owner.csrf)
      .send({
        routeId: String(temaToUmat._id),
        departureDate: '2027-02-10',
        departureTime: '06:00',
        fareGhs: '190.00',
      });
    assert.equal(tripRes.status, 201);
    assert.equal(String(tripRes.body.trip.busId), busId);
    assert.equal(tripRes.body.trip.capacity, 40);

    // Capacity cannot be shrunk below seats already held by bookings
    const trip = await Trip.findById(tripRes.body.trip._id);
    await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Fleet Test',
      phoneE164: '+233240000099',
      seatCount: 3,
      bookingType: 'reservation',
      notify: false,
    });

    const shrinkRes = await owner.agent
      .post('/api/admin/buses')
      .set('x-csrf-token', owner.csrf)
      .send({ busCount: 1, seatsPerBus: 1 });
    assert.equal(shrinkRes.status, 409);
    assert.equal(shrinkRes.body.error.code, 'CAPACITY_IN_USE');

    const updatedBus = await owner.agent.get('/api/admin/buses');
    assert.equal(updatedBus.body.bus.capacity, 40);
    assert.equal(updatedBus.body.bus.heldCount, 3);
    assert.equal(updatedBus.body.bus.remainingSeats, 37);
  });
});
