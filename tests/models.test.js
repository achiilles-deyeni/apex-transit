'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const {
  Stop,
  Route,
  Bus,
  Trip,
  Booking,
  Ticket,
  Payment,
  SmsLog,
  Counter,
} = require('../src/models');
const { nextSequence } = require('../src/models/Counter');
const { seedDatabase } = require('../scripts/seed');
const {
  normalizeGhanaPhone,
  toLocalGhanaPhone,
  maskPhone,
} = require('../src/utils/phone');
const {
  parseAccraDateTime,
  toAccraCompactDate,
  formatPesewas,
  formatPesewasAscii,
  ghsToPesewas,
} = require('../src/utils/time');
const {
  signQrPayload,
  verifyQrPayload,
  generateOpaqueToken,
  hmacSha256Hex,
} = require('../src/utils/crypto');

describe('Phase 1: Utilities', () => {
  it('normalizes valid Ghana phone numbers and rejects invalid ones', () => {
    assert.equal(normalizeGhanaPhone('0596011955'), '+233596011955');
    assert.equal(normalizeGhanaPhone('055 261 6090'), '+233552616090');
    assert.equal(normalizeGhanaPhone('233554904625'), '+233554904625');
    assert.equal(normalizeGhanaPhone('+233-207-364-783'), '+233207364783');
    assert.equal(normalizeGhanaPhone('12345'), null);
    assert.equal(normalizeGhanaPhone('+447911123456'), null);
    assert.equal(toLocalGhanaPhone('+233596011955'), '0596011955');
    assert.equal(maskPhone('+233596011955'), '+233****1955');
  });

  it('handles Africa/Accra dates and integer pesewa formatting', () => {
    const dt = parseAccraDateTime('2026-12-22', '06:30');
    assert.equal(dt.toISOString(), '2026-12-22T06:30:00.000Z');
    assert.equal(toAccraCompactDate(dt), '20261222');
    assert.equal(formatPesewas(19000), '₵190.00');
    assert.equal(formatPesewasAscii(19050), 'GHS 190.50');
    assert.equal(ghsToPesewas('190.5'), 19050);
    assert.throws(() => formatPesewas(190.5));
  });

  it('signs and verifies QR payloads without PII', () => {
    const secret = 'test-qr-secret-key-at-least-32-chars!!';
    const token = signQrPayload(
      { ticketId: '507f1f77bcf86cd799439011', ticketNumber: 'APX-20261228-001', version: 1 },
      secret
    );
    const decoded = verifyQrPayload(token, secret);
    assert.deepEqual(decoded, {
      ticketId: '507f1f77bcf86cd799439011',
      ticketNumber: 'APX-20261228-001',
      version: 1,
    });
    assert.equal(verifyQrPayload(`${token}x`, secret), null);
    assert.equal(verifyQrPayload(token, 'wrong-secret'), null);
  });
});

describe('Phase 1: Data Models & Indexes (Replica Set)', () => {
  before(async () => {
    await startTestDb();
  });

  after(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  it('seeds routes, stops, buses, trips, settings and owner idempotently', async () => {
    await seedDatabase({ quiet: true });
    await seedDatabase({ quiet: true });

    const stops = await Stop.find().sort({ defaultOrder: 1 });
    assert.equal(stops.length, 6);
    assert.deepEqual(
      stops.map((s) => s.slug),
      ['tema', 'china-mall', 'accra-mall', 'mallam', 'kasoa', 'umat']
    );

    const routes = await Route.find();
    assert.equal(routes.length, 2);

    const buses = await Bus.find();
    assert.equal(buses.length, 1, 'seed must maintain a single shared bus');
    assert.equal(buses[0].busCount, 1);
    assert.equal(buses[0].seatsPerBus, 45);
    assert.equal(buses[0].capacity, 45);
    assert.equal(buses[0].seats.filter((c) => c.type === 'seat').length, 45);

    const trips = await Trip.find();
    assert.equal(trips.length, 6);
  });

  it('derives bus capacity from busCount × seatsPerBus and builds a matching seat layout', async () => {
    const bus = await Bus.create({
      name: 'Apex Fleet',
      busCount: 2,
      seatsPerBus: 10,
      capacity: 999, // must be overwritten
    });
    assert.equal(bus.capacity, 20);
    assert.equal(bus.seats.filter((c) => c.type === 'seat').length, 20);
    assert.equal(bus.remainingSeats, 20);

    await assert.rejects(() =>
      Bus.create({ name: 'Zero Buses', busCount: 0, seatsPerBus: 10 })
    );
    await assert.rejects(() =>
      Bus.create({ name: 'Zero Seats', busCount: 1, seatsPerBus: 0 })
    );

    bus.heldCount = 15;
    bus.bookedCount = 5;
    assert.equal(bus.remainingSeats, 0);
  });

  it('enforces one active reservation per phone per trip via partial unique index', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    const base = {
      tripId: trip._id,
      routeId: temaToUmat._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Ama Mensah',
      phoneE164: '+233596011955',
      seatCount: 2,
      unitFarePesewas: trip.farePesewas,
      totalAmountPesewas: trip.farePesewas * 2,
      bookingType: 'reservation',
      status: 'reserved',
      holdExpiresAt: new Date(Date.now() + 3600_000),
    };

    await Booking.create({
      ...base,
      bookingRef: 'BKG-AAAA1111',
      accessTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
    });

    // Second active reservation for same phone & trip must fail with 11000
    await assert.rejects(
      () =>
        Booking.create({
          ...base,
          bookingRef: 'BKG-BBBB2222',
          accessTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
        }),
      (err) => err.code === 11000
    );

    // An expired/paid booking for the same phone & trip is allowed
    const expired = await Booking.create({
      ...base,
      bookingRef: 'BKG-CCCC3333',
      status: 'expired',
      accessTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
    });
    assert.equal(expired.status, 'expired');
  });

  it('enforces unique seat per trip for active tickets and allows multiple unassigned tickets', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });

    const booking = await Booking.create({
      bookingRef: 'BKG-GROUP001',
      tripId: trip._id,
      routeId: temaToUmat._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Kofi Owusu',
      phoneE164: '+233552616090',
      seatCount: 2,
      unitFarePesewas: trip.farePesewas,
      totalAmountPesewas: trip.farePesewas * 2,
      bookingType: 'pay_now',
      status: 'paid',
      holdExpiresAt: new Date(Date.now() + 900_000),
      accessTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
    });

    // Multiple unassigned tickets (seatLabel: null) on the same trip are allowed
    const t1 = await Ticket.create({
      ticketNumber: 'APX-20261228-001',
      bookingId: booking._id,
      tripId: trip._id,
      routeId: temaToUmat._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      passengerName: 'Kofi Owusu',
      phoneE164: '+233552616090',
      amountPesewas: trip.farePesewas,
      seatLabel: null,
      viewTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
    });
    const t2 = await Ticket.create({
      ticketNumber: 'APX-20261228-002',
      bookingId: booking._id,
      tripId: trip._id,
      routeId: temaToUmat._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      passengerName: 'Esi Owusu',
      phoneE164: '+233552616090',
      amountPesewas: trip.farePesewas,
      seatLabel: null,
      viewTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
    });

    // Assign seat 5 to t1
    t1.seatLabel = '5';
    t1.seatAssignedBy = 'passenger';
    t1.seatAssignedAt = new Date();
    await t1.save();

    // Assigning seat 5 to t2 must fail with 11000
    t2.seatLabel = '5';
    await assert.rejects(() => t2.save(), (err) => err.code === 11000);

    // If t1 is cancelled, seat 5 becomes reusable
    t1.status = 'cancelled';
    await t1.save();
    await t2.save();
    assert.equal(t2.seatLabel, '5');
  });

  it('enforces unique Payment.reference, SmsLog.idempotencyKey, and atomic Counters', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const booking = await Booking.create({
      bookingRef: 'BKG-PAY00001',
      tripId: trip._id,
      routeId: temaToUmat._id,
      pickupStopId: stopBySlug['tema']._id,
      dropoffStopId: stopBySlug['umat']._id,
      contactName: 'Yaw Boateng',
      phoneE164: '+233554904625',
      seatCount: 1,
      unitFarePesewas: trip.farePesewas,
      totalAmountPesewas: trip.farePesewas,
      bookingType: 'pay_now',
      status: 'pending_payment',
      holdExpiresAt: new Date(Date.now() + 900_000),
      accessTokenHash: hmacSha256Hex(generateOpaqueToken(), 'sec'),
    });

    await Payment.create({
      reference: 'APX-PAY-UNIQ-1',
      bookingId: booking._id,
      tripId: trip._id,
      expectedAmountPesewas: trip.farePesewas,
    });
    await assert.rejects(
      () =>
        Payment.create({
          reference: 'APX-PAY-UNIQ-1',
          bookingId: booking._id,
          tripId: trip._id,
          expectedAmountPesewas: trip.farePesewas,
        }),
      (err) => err.code === 11000
    );

    await SmsLog.create({
      idempotencyKey: 'booking:test:reserved',
      type: 'reservation_created',
      bookingId: booking._id,
      recipientE164: '+233554904625',
      senderId: 'ApexTransit',
      body: 'Test SMS',
      provider: 'dev',
      status: 'simulated',
    });
    await assert.rejects(
      () =>
        SmsLog.create({
          idempotencyKey: 'booking:test:reserved',
          type: 'reservation_created',
          bookingId: booking._id,
          recipientE164: '+233554904625',
          senderId: 'ApexTransit',
          body: 'Test SMS dup',
          provider: 'dev',
          status: 'simulated',
        }),
      (err) => err.code === 11000
    );

    const [a, b, c] = await Promise.all([
      nextSequence('ticket:20261228'),
      nextSequence('ticket:20261228'),
      nextSequence('ticket:20261228'),
    ]);
    assert.deepEqual([a, b, c].sort((x, y) => x - y), [1, 2, 3]);
    assert.equal((await Counter.findById('ticket:20261228')).seq, 3);
  });
});
