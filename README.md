# Apex Transit Booking Platform

Mobile-first bus booking, seat selection, Paystack payment, SMS notification, and station check-in platform for **Apex Transit** (Tema ↔ UMaT, Tarkwa).

- **Stack:** Node.js (LTS) + Express 4 + MongoDB (Mongoose, replica set / Atlas transactions) + HTML/CSS/vanilla JS + Bootstrap 5 (self-hosted) + EJS
- **Currency:** GHS (stored as integer pesewas everywhere; displayed as `₵190.00` using bundled Noto Sans TTF in PDFs)
- **Timezone:** `Africa/Accra` (GMT)
- **Payments:** Paystack (`card` & `mobile_money`), verified via raw-body HMAC webhook + verify API
- **SMS:** Swappable provider interface (`dev` logger default, **Arkesel v2** ready)

---

## Features

- **Passenger Flow (no account required):**
  1. Choose **From** and **Destination** from prefilled, admin-editable stop-point dropdowns (plus optional date) to see only matching departures with live remaining capacity.
  2. Pick ordered pickup & drop-off stops, seat count, and an optional **emergency contact** (name, phone, relationship).
  3. Verify Ghana phone number (`+233...`) by 6-digit SMS OTP.
  4. **Pay now** (15-min checkout hold, configurable) or **Reserve for 24 hours** (capped at booking close time).
  5. Pay via Paystack (MoMo & Card).
  6. **Only after server confirms payment**, the bus seat map opens to choose exact seats (or auto-assigns past cutoff).
  7. Ticket issued (`APX-YYYYMMDD-NNN`) with PII-free signed QR code, mobile web view, downloadable PDF, and SMS link.
  8. Retrieve bookings anytime via phone number + SMS code (`/bookings/lookup`), or follow **Track Bus** (`/track`) for live Google Maps GPS updates.

- **Correctness Guarantees:**
  - Capacity enforced with MongoDB multi-document transactions and atomic conditional updates (holds + paid never exceed capacity).
  - Restart-safe expiry sweeper (does **not** rely on MongoDB TTL indexes).
  - One active reservation per phone number per trip (partial unique index).
  - Unique seat per trip for active tickets (partial unique index; concurrent pick returns `409 Conflict`).
  - Paystack webhook supports both modern `Paystack-Signature` (`whsec_...`, 300s replay guard) and legacy `x-paystack-signature` (`sk_...`) over the raw body buffer.
  - Idempotent payment fulfillment, amount/currency verification, and late-payment handling (honoured if free, flagged for refund if full).
  - Unique `SmsLog.idempotencyKey` prevents duplicate SMS messages; failed SMS retried with exponential backoff.

- **Admin Dashboard (`/admin`):**
  - Role-based access (`owner` & `staff`), bcrypt passwords, Mongo-backed secure sessions, CSRF & rate limiting.
  - Manage stops (prefilled From/Destination dropdown options: UMaT → Kasoa → Mallam → Accra Mall → China Mall → Tema), routes, trips, fares, reschedules/cancellations (auto-notifies passengers).
  - Update the shared bus's **live GPS coordinates** for Google Maps tracking (`/track`).
  - View passenger emergency contacts in bookings and trip manifests (CSV/PDF).
  - Configure the single shared bus serving all routes: **Number of Buses** and **Seats per Bus** (capacity = buses × seats). Available seats are shared across every route and decrease immediately when a booking is made.
  - Live seat map & pickup-grouped passenger manifests (JSON, CSV, PDF).
  - QR / ticket check-in rejecting invalid, tampered, wrong-trip, outdated, cancelled, or already-used tickets.
  - Payments needing attention, revenue & occupancy reports, SMS log + retries, bulk SMS to a trip.
  - Cancel/move bookings with immutable `AuditLog`.
  - Manual "Mark as Paid" restricted strictly to **Owner** role with a mandatory recorded reason.

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env with your MongoDB Atlas URI, Paystack test keys, and secrets

# 3. Seed routes, stops, single shared bus, sample trips, settings & Owner account
npm run seed

# 4. Run development server
npm run dev

# 5. Run automated tests (uses in-memory MongoDB WiredTiger replica set)
npm test
```

Visit:
- Passenger site: `https://apex-transit-sigma.vercel.app/`
- Live bus tracking (Google Maps): `https://apex-transit-sigma.vercel.app/track`
- Booking lookup: `https://apex-transit-sigma.vercel.app/bookings/lookup`
- Admin login: `https://apex-transit-sigma.vercel.app/admin/login`

---

## Project Structure

- `src/config/` — Zod-validated env config & Mongoose connection
- `src/models/` — Mongoose schemas & critical partial unique indexes
- `src/middleware/` — Auth/RBAC, CSRF, rate limiting, NoSQL sanitization, validation, error handler
- `src/services/` — Booking/capacity holds, Paystack payments, seats/auto-assign, tickets/PDFKit, OTP, notifications, SMS providers, admin operations, audit logs
- `src/jobs/scheduler.js` — Restart-safe background sweeper (expiry, 3h warnings, auto-seats, 24h/2h reminders, SMS retries)
- `src/routes/` — Public pages/API, raw webhook route, admin pages/API
- `src/views/` & `src/public/` — EJS templates, self-hosted Bootstrap 5, navy/yellow/white CSS, vanilla JS
- `scripts/seed.js` — Idempotent database seed script
- `tests/` — Automated concurrency, expiry, payment, seat, ticket, SMS, admin, and security E2E tests
- `docs/DEPLOYMENT.md` — Production deployment guide (Atlas, Paystack webhooks, Arkesel, HTTPS)

---

## Notes on SMS & Testing

- Default `SMS_MODE=dev` logs SMS messages to the console and `SmsLog` table (`status: 'simulated'`) without sending to carriers. In non-production dev mode, the OTP code is also returned in the API response for quick manual testing; in production it is **never** returned or logged in plaintext.
- To test Arkesel safely before Sender ID approval, set `SMS_MODE=arkesel`, `ARKESEL_API_KEY=...`, and `ARKESEL_SANDBOX=true`.
