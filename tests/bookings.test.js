'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { createApp } = require('../src/app');
const { Bus, Trip, Booking, SmsLog } = require('../src/models');
const { seedDatabase } = require('../scripts/seed');
const {
  createHoldOrReservation,
  expireOverdueHolds,
  reconcileTripCounters,
} = require('../src/services/booking.service');
const { requestOtp, verifyOtp } = require('../src/services/otp.service');

async function getCsrf(agent) {
  const res = await agent.get('/api/csrf-token');
  assert.equal(res.status, 200);
  return res.body.csrfToken;
}

async function setSharedBusCapacity(capacity, { heldCount = 0, bookedCount = 0 } = {}) {
  const bus = await Bus.findOne().sort({ createdAt: 1 });
  bus.busCount = 1;
  bus.seatsPerBus = capacity;
  bus.seats = [];
  bus.layoutRows = undefined;
  bus.layoutCols = undefined;
  bus.heldCount = heldCount;
  bus.bookedCount = bookedCount;
  await bus.save();
  return bus;
}

describe('Phase 2: Trips, Stops, OTP & Capacity Holds', () => {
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

  it('prevents overbooking when two (or five) users race for the last place', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    // Leave exactly 1 place remaining on the single shared bus
    trip.capacity = 5;
    trip.heldCount = 4;
    trip.bookedCount = 0;
    await trip.save();
    await setSharedBusCapacity(5, { heldCount: 4 });

    const phones = [
      '+233240000001',
      '+233240000002',
      '+233240000003',
      '+233240000004',
      '+233240000005',
    ];

    const outcomes = await Promise.allSettled(
      phones.map((phoneE164, idx) =>
        createHoldOrReservation({
          tripId: trip._id,
          pickupStopId: stopBySlug['tema']._id,
          dropoffStopId: stopBySlug['umat']._id,
          contactName: `Student ${idx + 1}`,
          phoneE164,
          seatCount: 1,
          bookingType: idx % 2 === 0 ? 'pay_now' : 'reservation',
          notify: false,
        })
      )
    );

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    assert.equal(fulfilled.length, 1, 'Strictly 1 concurrent request must claim the last place');
    assert.equal(rejected.length, 4);
    for (const r of rejected) {
      assert.equal(r.reason.code, 'TRIP_FULL');
    }

    const updatedTrip = await Trip.findById(trip._id);
    assert.equal(updatedTrip.heldCount, 5);
    const updatedBus = await Bus.findById(trip.busId);
    assert.equal(updatedBus.heldCount, 5);
    assert.equal(updatedBus.remainingSeats, 0, 'Available seats must reduce after booking');
    assert.equal(await Booking.countDocuments({ tripId: trip._id }), 1);
  });

  it('enforces atomic multi-seat holds so total seats never exceed capacity', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    trip.capacity = 3;
    trip.heldCount = 0;
    trip.bookedCount = 0;
    await trip.save();
    await setSharedBusCapacity(3);

    const outcomes = await Promise.allSettled([
      createHoldOrReservation({
        tripId: trip._id,
        pickupStopId: stopBySlug['china-mall']._id,
        dropoffStopId: stopBySlug['umat']._id,
        contactName: 'Group A',
        phoneE164: '+233241111111',
        seatCount: 2,
        bookingType: 'pay_now',
        notify: false,
      }),
      createHoldOrReservation({
        tripId: trip._id,
        pickupStopId: stopBySlug['accra-mall']._id,
        dropoffStopId: stopBySlug['umat']._id,
        contactName: 'Group B',
        phoneE164: '+233242222222',
        seatCount: 2,
        bookingType: 'pay_now',
        notify: false,
      }),
    ]);

    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
    const updatedTrip = await Trip.findById(trip._id);
    assert.equal(updatedTrip.heldCount, 2);
  });

  it('rejects drop-off stops before or equal to pickup stops and duplicate active reservations', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    // Kasoa (order 5) -> Mallam (order 4) must fail on Tema->UMaT
    await assert.rejects(
      () =>
        createHoldOrReservation({
          tripId: trip._id,
          pickupStopId: stopBySlug['kasoa']._id,
          dropoffStopId: stopBySlug['mallam']._id,
          contactName: 'Test Student',
          phoneE164: '+233591111111',
          seatCount: 1,
          bookingType: 'reservation',
          notify: false,
        }),
      (err) => err.code === 'STOP_ORDER_INVALID'
    );

    // Same phone creates one reservation
    await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['kasoa']._id,
      contactName: 'Test Student',
      phoneE164: '+233591111111',
      seatCount: 2,
      bookingType: 'reservation',
      notify: false,
    });

    // Second reservation for same phone & trip must fail AND NOT leak heldCount
    await assert.rejects(
      () =>
        createHoldOrReservation({
          tripId: trip._id,
          pickupStopId: stopBySlug['tema']._id,
          dropoffStopId: stopBySlug['umat']._id,
          contactName: 'Test Student',
          phoneE164: '+233591111111',
          seatCount: 1,
          bookingType: 'reservation',
          notify: false,
        }),
      (err) => err.code === 'DUPLICATE_RESERVATION'
    );

    const updatedTrip = await Trip.findById(trip._id);
    assert.equal(updatedTrip.heldCount, 2, 'Failed duplicate reservation must not consume capacity');
  });

  it('caps reservation expiry at bookingClosesAt and releases capacity idempotently', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const now = new Date();
    trip.departureAt = new Date(now.getTime() + 4 * 60 * 60 * 1000);
    trip.bookingClosesAt = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    await trip.save();

    const { booking } = await createHoldOrReservation({
      tripId: trip._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Kwame Nkrumah',
      phoneE164: '+233551112223',
      seatCount: 2,
      bookingType: 'reservation',
      now,
      notify: true,
    });

    // Must be capped at bookingClosesAt (3h), not 24h
    assert.equal(booking.holdExpiresAt.getTime(), trip.bookingClosesAt.getTime());
    assert.equal((await Trip.findById(trip._id)).heldCount, 2);

    // Move clock past expiry — simulates process restart running sweeper later
    const afterExpiry = new Date(trip.bookingClosesAt.getTime() + 60_000);
    const [run1, run2] = await Promise.all([
      expireOverdueHolds({ now: afterExpiry, notify: true }),
      expireOverdueHolds({ now: afterExpiry, notify: true }),
    ]);

    assert.equal(run1.expiredCount + run2.expiredCount, 1);
    assert.equal(run1.releasedPlaces + run2.releasedPlaces, 2);
    assert.equal((await Trip.findById(trip._id)).heldCount, 0);
    assert.equal((await Booking.findById(booking._id)).status, 'expired');

    // Only one reservation_expired SMS should ever be logged (unique idempotencyKey)
    const expiredSmsCount = await SmsLog.countDocuments({
      bookingId: booking._id,
      type: 'reservation_expired',
    });
    assert.equal(expiredSmsCount, 1);

    const recon = await reconcileTripCounters(trip._id);
    assert.equal(recon.changed, false);
  });

  it('runs full API flow: routes -> trips -> OTP -> booking -> lookup', async () => {
    const { stopBySlug } = await seedDatabase({ quiet: true });
    const agent = request.agent(app);

    const routesRes = await agent.get('/api/routes');
    assert.equal(routesRes.status, 200);
    assert.equal(routesRes.body.routes.length, 2);
    const temaRoute = routesRes.body.routes.find((r) => r.code === 'TEMA-UMAT');

    const tripsRes = await agent.get(`/api/trips?routeId=${temaRoute._id}`);
    assert.equal(tripsRes.status, 200);
    assert.ok(tripsRes.body.trips.length >= 1);
    const trip = tripsRes.body.trips[0];

    const csrf = await getCsrf(agent);

    // Booking without OTP cookie must return 401
    const unauthRes = await agent
      .post('/api/bookings')
      .set('x-csrf-token', csrf)
      .send({
        tripId: trip._id,
        pickupStopId: String(stopBySlug['tema']._id),
        dropoffStopId: String(stopBySlug['umat']._id),
        contactName: 'Akua Sarpong',
        seatCount: 2,
        bookingType: 'reservation',
      });
    assert.equal(unauthRes.status, 401);

    // Booking without CSRF token must return 403
    const noCsrfRes = await agent.post('/api/otp/request').send({
      phone: '0596011955',
      purpose: 'booking',
    });
    assert.equal(noCsrfRes.status, 403);

    // Request & verify OTP for booking
    const otpReq = await agent
      .post('/api/otp/request')
      .set('x-csrf-token', csrf)
      .send({ phone: '0596011955', purpose: 'booking' });
    assert.equal(otpReq.status, 200);
    assert.match(otpReq.body.devOtp, /^\d{6}$/);

    // Wrong code fails
    const badVerify = await agent
      .post('/api/otp/verify')
      .set('x-csrf-token', csrf)
      .send({ phone: '0596011955', purpose: 'booking', code: '000000' === otpReq.body.devOtp ? '111111' : '000000' });
    assert.equal(badVerify.status, 400);

    // Right code succeeds & sets HttpOnly cookie
    const goodVerify = await agent
      .post('/api/otp/verify')
      .set('x-csrf-token', csrf)
      .send({ phone: '0596011955', purpose: 'booking', code: otpReq.body.devOtp });
    assert.equal(goodVerify.status, 200);

    // Create 2-seat reservation
    const bookRes = await agent
      .post('/api/bookings')
      .set('x-csrf-token', csrf)
      .send({
        tripId: trip._id,
        pickupStopId: String(stopBySlug['china-mall']._id),
        dropoffStopId: String(stopBySlug['umat']._id),
        contactName: 'Akua Sarpong',
        email: 'akua@example.com',
        seatCount: 2,
        bookingType: 'reservation',
      });
    assert.equal(bookRes.status, 201);
    assert.equal(bookRes.body.booking.seatCount, 2);
    assert.equal(bookRes.body.booking.totalAmountPesewas, trip.farePesewas * 2);
    assert.ok(bookRes.body.accessToken);

    // Status check via secure token
    const statusRes = await agent.get(`/api/bookings/${bookRes.body.accessToken}/status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.booking.status, 'reserved');

    // Lookup OTP flow
    const lReq = await requestOtp({ phone: '0596011955', purpose: 'lookup' });
    const lVer = await verifyOtp({ phone: '0596011955', purpose: 'lookup', code: lReq.devOtp });
    const mineRes = await agent
      .get('/api/bookings/mine')
      .set('Cookie', `apx_otp_lookup=${lVer.verifiedToken}`);
    assert.equal(mineRes.status, 200);
    assert.equal(mineRes.body.bookings.length, 1);
    assert.equal(mineRes.body.bookings[0].bookingRef, bookRes.body.booking.bookingRef);
  });

  it('reduces available seats across all routes after a booking on the single shared bus', async () => {
    const { temaToUmat, umatToTema, stopBySlug } = await seedDatabase({ quiet: true });
    await setSharedBusCapacity(10);

    const before = await request(app).get('/api/trips');
    assert.equal(before.status, 200);
    assert.ok(before.body.trips.length >= 2);
    for (const t of before.body.trips) {
      assert.equal(t.capacity, 10);
      assert.equal(t.remainingPlaces, 10);
      assert.equal(t.availableSeats, 10);
    }

    const outbound = await Trip.findOne({ routeId: temaToUmat._id });
    const inbound = await Trip.findOne({ routeId: umatToTema._id });

    const { booking } = await createHoldOrReservation({
      tripId: outbound._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Shared Bus Passenger',
      phoneE164: '+233249999001',
      seatCount: 3,
      bookingType: 'reservation',
      notify: false,
    });

    assert.equal((await Bus.findById(outbound.busId)).remainingSeats, 7);

    // Both routes (and every trip) see the reduced shared available seats
    const after = await request(app).get('/api/trips');
    for (const t of after.body.trips) {
      assert.equal(t.remainingPlaces, 7, 'available seats must reduce after booking');
      assert.equal(t.availableSeats, 7);
    }

    const detail = await request(app).get(`/api/trips/${inbound._id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.trip.capacity, 10);
    assert.equal(detail.body.trip.remainingPlaces, 7);
    assert.equal(detail.body.trip.availableSeats, 7);

    // Expiry releases those seats back to the shared pool
    await expireOverdueHolds({
      now: new Date(booking.holdExpiresAt.getTime() + 10_000),
      notify: false,
    });
    assert.equal((await Bus.findById(outbound.busId)).remainingSeats, 10);
    const restored = await request(app).get('/api/trips');
    for (const t of restored.body.trips) {
      assert.equal(t.remainingPlaces, 10);
    }
  });
});
