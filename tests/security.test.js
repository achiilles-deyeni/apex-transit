'use strict';

const TEST_SECRET_KEY = 'sk_test_e2e_secret_key_apex_12345';
const TEST_WEBHOOK_SECRET = 'whsec_e2e_webhook_secret_apex_98765';
process.env.PAYSTACK_SECRET_KEY = TEST_SECRET_KEY;
process.env.PAYSTACK_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { startTestDb, clearTestDb, stopTestDb } = require('./setup');
const { loadEnv } = require('../src/config/env');
const { createApp } = require('../src/app');
const { stripDangerousKeys } = require('../src/middleware/sanitize');
const { seedDatabase } = require('../scripts/seed');
const { setPaystackClient } = require('../src/services/payment.service');
const { hmacSha512Hex } = require('../src/utils/crypto');
const { env } = require('../src/config/env');

describe('Phase 7: Security & Full Search-to-Scanned-Ticket E2E', () => {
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

  it('rejects missing or weak secrets in production mode', () => {
    assert.throws(
      () => loadEnv({ NODE_ENV: 'production', MONGODB_URI: 'mongodb+srv://x', SESSION_SECRET: 'short' }),
      /Missing or weak required production env var/
    );
  });

  it('strips MongoDB operator keys recursively', () => {
    const clean = stripDangerousKeys({
      name: 'Ama',
      $gt: '',
      nested: { 'a.b': 1, $ne: null, ok: true },
      arr: [{ $where: '1', val: 2 }],
    });
    assert.deepEqual(clean, {
      name: 'Ama',
      nested: { ok: true },
      arr: [{ val: 2 }],
    });
  });

  it('sets Helmet security headers on HTTP responses', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.headers['content-security-policy']);
    assert.ok(res.headers['x-frame-options']);
  });

  it('completes full passenger journey: search -> OTP -> Pay now -> webhook -> seat -> ticket PDF -> QR check-in', async () => {
    await seedDatabase({ quiet: true });
    const passenger = request.agent(app);

    // 1. Search routes & trips
    const routesRes = await passenger.get('/api/routes');
    assert.equal(routesRes.status, 200);
    const temaRoute = routesRes.body.routes.find((r) => r.code === 'TEMA-UMAT');
    const pickup = temaRoute.stops.find((s) => s.name === 'China Mall');
    const dropoff = temaRoute.stops.find((s) => s.name === 'UMaT');

    const tripsRes = await passenger.get(`/api/trips?routeId=${temaRoute._id}`);
    const trip = tripsRes.body.trips[0];

    // 2. CSRF + OTP verification
    const csrf = (await passenger.get('/api/csrf-token')).body.csrfToken;
    const otpReq = await passenger
      .post('/api/otp/request')
      .set('x-csrf-token', csrf)
      .send({ phone: '0596011955', purpose: 'booking' });
    assert.equal(otpReq.status, 200);

    const otpVer = await passenger
      .post('/api/otp/verify')
      .set('x-csrf-token', csrf)
      .send({ phone: '0596011955', purpose: 'booking', code: otpReq.body.devOtp });
    assert.equal(otpVer.status, 200);

    // 3. Create Pay-Now hold
    const bookRes = await passenger
      .post('/api/bookings')
      .set('x-csrf-token', csrf)
      .send({
        tripId: trip._id,
        pickupStopId: pickup.stopId,
        dropoffStopId: dropoff.stopId,
        contactName: 'Nana Yaw',
        seatCount: 1,
        bookingType: 'pay_now',
      });
    assert.equal(bookRes.status, 201);
    const accessToken = bookRes.body.accessToken;

    // 4. Initialize Paystack payment on server
    setPaystackClient({
      async initializeTransaction(payload) {
        return {
          authorization_url: `https://checkout.paystack.com/e2e_${payload.reference}`,
          access_code: `ac_${payload.reference}`,
          reference: payload.reference,
        };
      },
      async verifyTransaction(ref) {
        return {
          id: 555001,
          reference: ref,
          status: 'success',
          amount: trip.farePesewas,
          currency: 'GHS',
          channel: 'mobile_money',
        };
      },
    });

    const payInit = await passenger
      .post('/api/payments/initialize')
      .set('x-csrf-token', csrf)
      .send({ accessToken });
    assert.equal(payInit.status, 200);
    const ref = payInit.body.payment.reference;

    // 5. Simulate signed Paystack webhook (modern Paystack-Signature header)
    const rawWebhook = JSON.stringify({
      event: 'charge.success',
      data: {
        id: 555001,
        reference: ref,
        status: 'success',
        amount: trip.farePesewas,
        currency: 'GHS',
        channel: 'mobile_money',
        paid_at: new Date().toISOString(),
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sigHeader = `t=${ts},v1=whk_e2e:${hmacSha512Hex(Buffer.from(`${ts}.${rawWebhook}`), TEST_WEBHOOK_SECRET)}`;
    const whRes = await request(app)
      .post('/api/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('Paystack-Signature', sigHeader)
      .send(rawWebhook);
    assert.equal(whRes.status, 200);

    // 6. Open seat map (using passenger's accessToken) and select Seat 12
    const mapRes = await passenger.get(`/api/seats/${accessToken}/map`);
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.body.tickets.length, 1);
    const ticketId = mapRes.body.tickets[0]._id;

    const pickRes = await passenger
      .post(`/api/seats/${accessToken}/select`)
      .set('x-csrf-token', csrf)
      .send({ selections: [{ ticketId, seatLabel: '12', passengerName: 'Nana Yaw' }] });
    assert.equal(pickRes.status, 200);
    const viewToken = pickRes.body.tickets[0].viewToken;

    // 7. View ticket JSON + PDF
    const ticketJson = await passenger.get(`/api/tickets/${viewToken}`);
    assert.equal(ticketJson.status, 200);
    assert.equal(ticketJson.body.ticket.seatLabel, '12');

    const pdfRes = await passenger.get(`/tickets/${viewToken}/pdf`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers['content-type'], 'application/pdf');

    // 8. Admin signs in and checks in ticket via signed QR token
    const { Ticket } = require('../src/models');
    const { signQrPayload } = require('../src/utils/crypto');
    const ticketDoc = await Ticket.findOne({ _id: ticketId });
    const qrToken = signQrPayload(
      { ticketId: ticketDoc._id, ticketNumber: ticketDoc.ticketNumber, version: ticketDoc.qrTokenVersion },
      env.QR_SIGNING_SECRET
    );

    const admin = request.agent(app);
    const aCsrf1 = (await admin.get('/api/csrf-token')).body.csrfToken;
    const aLogin = await admin
      .post('/api/admin/auth/login')
      .set('x-csrf-token', aCsrf1)
      .send({ email: env.SEED_OWNER_EMAIL, password: env.SEED_OWNER_PASSWORD });
    assert.equal(aLogin.status, 200);
    const aCsrf = aLogin.body.csrfToken;

    const checkin1 = await admin
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', aCsrf)
      .send({ qrToken, tripId: trip._id });
    assert.equal(checkin1.status, 200);
    assert.equal(checkin1.body.ticket.seatLabel, '12');

    // Duplicate scan rejected!
    const checkin2 = await admin
      .post('/api/admin/checkin/verify')
      .set('x-csrf-token', aCsrf)
      .send({ qrToken, tripId: trip._id });
    assert.equal(checkin2.status, 409);
  });
});
