'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { createApp } = require('../src/app');
const { env } = require('../src/config/env');
const { Location, Booking, Trip } = require('../src/models');
const { seedDatabase } = require('../scripts/seed');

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

async function verifyPhone(agent, phone) {
  const csrfRes = await agent.get('/api/csrf-token');
  const req = await agent
    .post('/api/otp/request')
    .set('x-csrf-token', csrfRes.body.csrfToken)
    .send({ phone, purpose: 'booking' });
  assert.equal(req.status, 200);
  const ver = await agent
    .post('/api/otp/verify')
    .set('x-csrf-token', csrfRes.body.csrfToken)
    .send({ phone, purpose: 'booking', code: req.body.devOtp });
  assert.equal(ver.status, 200);
  return csrfRes.body.csrfToken;
}

describe('Homepage Locations, Emergency Contact & Live GPS Tracking', () => {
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

  it('serves From/Destination dropdowns from admin-managed locations and filters trips', async () => {
    await seedDatabase({ quiet: true });

    // Homepage shows From and Destination dropdowns, not a crowded all-routes schedule
    const home = await request(app).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /id="fromSelect"/);
    assert.match(home.text, /id="destinationSelect"/);
    assert.doesNotMatch(home.text, /id="routeSelect"/);
    assert.match(home.text, /id="searchPrompt"/);

    // Seeded locations are the active route endpoints
    const pubLoc = await request(app).get('/api/locations');
    assert.equal(pubLoc.status, 200);
    assert.deepEqual(
      pubLoc.body.locations.map((l) => l.name).sort(),
      ['Tema', 'UMaT']
    );

    const fromTrips = await request(app).get('/api/trips?from=Tema&destination=UMaT');
    assert.equal(fromTrips.status, 200);
    assert.equal(fromTrips.body.trips.length, 3);
    assert.ok(fromTrips.body.trips.every((t) => t.origin === 'Tema' && t.destination === 'UMaT'));

    const noTrips = await request(app).get('/api/trips?from=UMaT&destination=Tema&date=2020-01-01');
    assert.equal(noTrips.status, 200);
    assert.equal(noTrips.body.trips.length, 0);

    // Admin can add, disable, rename, and delete locations
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);
    const created = await owner.agent
      .post('/api/admin/locations')
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Accra', order: 3 });
    assert.equal(created.status, 201);

    const dup = await owner.agent
      .post('/api/admin/locations')
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Accra' });
    assert.equal(dup.status, 409);

    const disabled = await owner.agent
      .put(`/api/admin/locations/${created.body.location._id}`)
      .set('x-csrf-token', owner.csrf)
      .send({ isActive: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.location.isActive, false);

    const pubAfterDisable = await request(app).get('/api/locations');
    assert.equal(pubAfterDisable.body.locations.length, 2);

    // Deleting a location referenced by a route is blocked
    const temaLoc = await Location.findOne({ slug: 'tema' });
    const blocked = await owner.agent
      .delete(`/api/admin/locations/${temaLoc._id}`)
      .set('x-csrf-token', owner.csrf);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'LOCATION_IN_USE');

    // Renaming a location keeps matching route endpoints in sync
    const renamedLoc = await owner.agent
      .put(`/api/admin/locations/${temaLoc._id}`)
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Tema Port' });
    assert.equal(renamedLoc.status, 200);
    const syncedTrips = await request(app).get('/api/trips?from=Tema%20Port&destination=UMaT');
    assert.equal(syncedTrips.status, 200);
    assert.equal(syncedTrips.body.trips.length, 3);

    // Admin can change a route's From / Destination to another active location
    const routeRes = await owner.agent.get('/api/admin/routes');
    const temaUmat = routeRes.body.routes.find((r) => r.code === 'TEMA-UMAT');
    const renamed = await owner.agent
      .put(`/api/admin/routes/${temaUmat._id}`)
      .set('x-csrf-token', owner.csrf)
      .send({ origin: 'UMaT', destination: 'Tema Port' });
    assert.equal(renamed.status, 200);

    const flipped = await request(app).get('/api/trips?from=UMaT&destination=Tema%20Port');
    assert.equal(flipped.status, 200);
    assert.equal(flipped.body.trips.length, 6);
    assert.ok(flipped.body.trips.every((t) => t.origin === 'UMaT' && t.destination === 'Tema Port'));

    // Unused location can be deleted
    const deleted = await owner.agent
      .delete(`/api/admin/locations/${created.body.location._id}`)
      .set('x-csrf-token', owner.csrf);
    assert.equal(deleted.status, 200);
  });

  it('saves emergency contact details on booking and exposes them to admin and manifests', async () => {
    const { temaToUmat, stopBySlug } = await seedDatabase({ quiet: true });
    const trip = await Trip.findOne({ routeId: temaToUmat._id });
    const phone = '0240000111';
    const agent = request.agent(app);
    const csrf = await verifyPhone(agent, phone);

    // Partial emergency contact is rejected
    const invalid = await agent
      .post('/api/bookings')
      .set('x-csrf-token', csrf)
      .send({
        tripId: String(trip._id),
        pickupStopId: String(stopBySlug['tema']._id),
        dropoffStopId: String(stopBySlug['umat']._id),
        contactName: 'Kofi Mensah',
        seatCount: 1,
        bookingType: 'reservation',
        emergencyContact: { name: 'Ama Mensah' },
      });
    assert.equal(invalid.status, 400);

    const ok = await agent
      .post('/api/bookings')
      .set('x-csrf-token', csrf)
      .send({
        tripId: String(trip._id),
        pickupStopId: String(stopBySlug['tema']._id),
        dropoffStopId: String(stopBySlug['umat']._id),
        contactName: 'Kofi Mensah',
        seatCount: 1,
        bookingType: 'reservation',
        emergencyContact: {
          name: 'Ama Mensah',
          phone: '0241234567',
          relationship: 'Sister',
        },
      });
    assert.equal(ok.status, 201);

    const bookingDoc = await Booking.findById(ok.body.booking._id);
    assert.equal(bookingDoc.emergencyContact.name, 'Ama Mensah');
    assert.equal(bookingDoc.emergencyContact.phone, '0241234567');
    assert.equal(bookingDoc.emergencyContact.relationship, 'Sister');

    // Owner marks paid -> ticket + manifest includes emergency contact
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);
    const adminBookings = await owner.agent.get('/api/admin/bookings');
    const listed = adminBookings.body.bookings.find((b) => b.bookingRef === bookingDoc.bookingRef);
    assert.equal(listed.emergencyContact.name, 'Ama Mensah');

    const mark = await owner.agent
      .post(`/api/admin/bookings/${bookingDoc._id}/mark-paid`)
      .set('x-csrf-token', owner.csrf)
      .send({ reason: 'Cash payment at station' });
    assert.equal(mark.status, 200);

    const manifest = await owner.agent.get(`/api/admin/trips/${trip._id}/manifest`);
    assert.equal(manifest.status, 200);
    const passenger = manifest.body.groups.flatMap((g) => g.passengers)[0];
    assert.equal(passenger.emergencyContact.phone, '0241234567');

    const csv = await owner.agent.get(`/api/admin/trips/${trip._id}/manifest?format=csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.text, /Emergency Contact/);
    assert.match(csv.text, /Ama Mensah/);
  });

  it('updates the shared bus GPS and serves a Google Maps tracker to passengers', async () => {
    await seedDatabase({ quiet: true });
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);

    const before = await request(app).get('/api/tracking');
    assert.equal(before.status, 200);
    assert.equal(before.body.bus.gps, null);

    const unauth = await request(app)
      .put('/api/admin/buses/gps')
      .send({ lat: 5.6698, lng: -0.0166 });
    assert.equal(unauth.status, 401);

    const bad = await owner.agent
      .put('/api/admin/buses/gps')
      .set('x-csrf-token', owner.csrf)
      .send({ lat: 95, lng: -0.0166 });
    assert.equal(bad.status, 400);

    const updated = await owner.agent
      .put('/api/admin/buses/gps')
      .set('x-csrf-token', owner.csrf)
      .send({ lat: 5.6698, lng: -0.0166 });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.gps.lat, 5.6698);
    assert.equal(updated.body.gps.lng, -0.0166);

    const after = await request(app).get('/api/tracking');
    assert.equal(after.status, 200);
    assert.equal(after.body.bus.gps.lat, 5.6698);
    assert.equal(after.body.bus.gps.lng, -0.0166);
    assert.ok(after.body.bus.gps.updatedAt);

    const trackPage = await request(app).get('/track');
    assert.equal(trackPage.status, 200);
    assert.match(trackPage.text, /Live Bus Tracking/);
    assert.match(trackPage.text, /\/js\/track\.js/);

    const cfg = await request(app).get('/api/config/public');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.googleMapsApiKey, env.GOOGLE_MAPS_API_KEY || '');

    // CSP must permit Google Maps scripts and embeds
    assert.match(trackPage.headers['content-security-policy'], /maps\.googleapis\.com/);
    assert.match(trackPage.headers['content-security-policy'], /maps\.google\.com/);
  });
});
