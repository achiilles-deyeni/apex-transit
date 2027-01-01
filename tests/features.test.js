'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { createApp } = require('../src/app');
const { env } = require('../src/config/env');
const { Stop, Route, Booking, Trip } = require('../src/models');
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

describe('Homepage Stop Dropdowns, Emergency Contact & Live GPS Tracking', () => {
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

  it('prefills From/Destination dropdowns with the stop points and lets admin edit them', async () => {
    const expectedStops = ['UMaT', 'Kasoa', 'Mallam', 'Accra Mall', 'China Mall', 'Tema'];
    await seedDatabase({ quiet: true });

    // Homepage shows From and Destination dropdowns prefilled with the stop points in order
    const home = await request(app).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /id="fromSelect"/);
    assert.match(home.text, /id="destinationSelect"/);
    assert.doesNotMatch(home.text, /id="routeSelect"/);
    assert.match(home.text, /id="searchPrompt"/);
    const optionLabels = [...home.text.matchAll(/<option value="([^"]*)">/g)].map((m) => m[1]);
    assert.deepEqual(optionLabels, ['', ...expectedStops, '', ...expectedStops]);

    const pubStops = await request(app).get('/api/stops');
    assert.equal(pubStops.status, 200);
    assert.deepEqual(pubStops.body.stops.map((s) => s.name), expectedStops);

    // Search matches any valid ordered pair of stop points on a route
    const umatToKasoa = await request(app).get('/api/trips?from=UMaT&destination=Kasoa');
    assert.equal(umatToKasoa.status, 200);
    assert.equal(umatToKasoa.body.trips.length, 3);
    assert.ok(umatToKasoa.body.trips.every((t) => t.routeCode === 'UMAT-TEMA'));

    const mallamToAccraMall = await request(app).get('/api/trips?from=Mallam&destination=Accra%20Mall');
    assert.equal(mallamToAccraMall.status, 200);
    assert.equal(mallamToAccraMall.body.trips.length, 3);
    assert.ok(mallamToAccraMall.body.trips.every((t) => t.routeCode === 'UMAT-TEMA'));

    const accraMallToMallam = await request(app).get('/api/trips?from=Accra%20Mall&destination=Mallam');
    assert.equal(accraMallToMallam.status, 200);
    assert.equal(accraMallToMallam.body.trips.length, 3);
    assert.ok(accraMallToMallam.body.trips.every((t) => t.routeCode === 'TEMA-UMAT'));

    // Wrong direction on a specific route does not match
    const umatRoute = await Route.findOne({ code: 'UMAT-TEMA' });
    const invalidDirection = await request(app).get(
      `/api/trips?routeId=${umatRoute._id}&from=Tema&destination=UMaT`
    );
    assert.equal(invalidDirection.status, 200);
    assert.equal(invalidDirection.body.trips.length, 0);

    const noTrips = await request(app).get('/api/trips?from=UMaT&destination=Tema&date=2020-01-01');
    assert.equal(noTrips.status, 200);
    assert.equal(noTrips.body.trips.length, 0);

    // Booking page carries the chosen From / Destination to prefill pickup and drop-off
    const bookPage = await request(app).get(
      `/book/${umatToKasoa.body.trips[0]._id}?from=UMaT&destination=Kasoa`
    );
    assert.equal(bookPage.status, 200);
    assert.match(bookPage.text, /data-preselect-from="UMaT"/);
    assert.match(bookPage.text, /data-preselect-destination="Kasoa"/);

    // Admin can add, duplicate-check, reorder, rename, disable, and delete stops
    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);
    const created = await owner.agent
      .post('/api/admin/stops')
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Winneba', defaultOrder: 7 });
    assert.equal(created.status, 201);

    const dup = await owner.agent
      .post('/api/admin/stops')
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Winneba' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'STOP_EXISTS');

    const pubAfterAdd = await request(app).get('/api/stops');
    assert.equal(pubAfterAdd.body.stops.length, 7);
    assert.equal(pubAfterAdd.body.stops[6].name, 'Winneba');

    const reordered = await owner.agent
      .put(`/api/admin/stops/${created.body.stop._id}`)
      .set('x-csrf-token', owner.csrf)
      .send({ defaultOrder: 0 });
    assert.equal(reordered.status, 200);
    const pubAfterReorder = await request(app).get('/api/stops');
    assert.equal(pubAfterReorder.body.stops[0].name, 'Winneba');

    const disabled = await owner.agent
      .put(`/api/admin/stops/${created.body.stop._id}`)
      .set('x-csrf-token', owner.csrf)
      .send({ isActive: false });
    assert.equal(disabled.status, 200);
    const pubAfterDisable = await request(app).get('/api/stops');
    assert.deepEqual(pubAfterDisable.body.stops.map((s) => s.name), expectedStops);

    // Deleting a stop used by routes is blocked
    const temaStop = await Stop.findOne({ slug: 'tema' });
    const blocked = await owner.agent
      .delete(`/api/admin/stops/${temaStop._id}`)
      .set('x-csrf-token', owner.csrf);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'STOP_IN_USE');

    // Renaming a stop keeps route endpoints in sync and updates search results
    const renamedStop = await owner.agent
      .put(`/api/admin/stops/${temaStop._id}`)
      .set('x-csrf-token', owner.csrf)
      .send({ name: 'Tema Port' });
    assert.equal(renamedStop.status, 200);
    const syncedTrips = await request(app).get('/api/trips?from=UMaT&destination=Tema%20Port');
    assert.equal(syncedTrips.status, 200);
    assert.equal(syncedTrips.body.trips.length, 3);

    // Unused stop can be deleted
    const deleted = await owner.agent
      .delete(`/api/admin/stops/${created.body.stop._id}`)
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

  it('uses the ApexTransitBadge logo on every website page', async () => {
    await seedDatabase({ quiet: true });
    const badge = '/images/apex-transit-badge.png';
    const img = await request(app).get(badge);
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    assert.ok(img.body.length > 1000);

    for (const url of ['/', '/track', '/bookings/lookup', '/admin/login']) {
      const page = await request(app).get(url);
      assert.equal(page.status, 200);
      assert.ok(page.text.includes(badge), `${url} is missing the badge logo`);
    }

    const owner = await loginAs(app, env.SEED_OWNER_EMAIL, env.SEED_OWNER_PASSWORD);
    const dashboard = await owner.agent.get('/admin');
    assert.equal(dashboard.status, 200);
    assert.ok(dashboard.text.includes(badge));

    // No legacy text wordmark remains in any view template
    const viewsDir = path.join(__dirname, '..', 'src', 'views');
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ejs')) {
          assert.doesNotMatch(fs.readFileSync(full, 'utf8'), /APEX\s*<?span>\s*(TRANSIT|ADMIN)/,
            `${full} still contains the default text logo`);
        }
      }
    }
    walk(viewsDir);
  });
});
