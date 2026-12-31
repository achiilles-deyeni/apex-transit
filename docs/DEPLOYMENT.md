# Apex Transit — Production Deployment Guide

## 1. Prerequisites
- **Node.js** 20+ LTS (verified on Node 24)
- **MongoDB Atlas** cluster (M0+ works — Atlas clusters are replica sets, required for multi-document transactions!)
- **Paystack** account (start with Test Mode keys `sk_test_...` / `pk_test_...`, switch to Live after end-to-end verification)
- **Arkesel** account with approved Sender ID (`ApexTransit`, max 11 characters)
- HTTPS hosting (Vercel, Render, Railway, Fly.io, DigitalOcean App Platform, or VPS + Nginx + Certbot)

> **Vercel note:** `vercel.json` pins the serverless entrypoint to `api/index.js`, which connects to MongoDB before creating the Express app (`src/app.js` is a factory, not a default export). Set all production environment variables listed in §3 in the Vercel project settings; `TRUST_PROXY=1` is applied automatically in the Vercel handler.

---

## 2. MongoDB Atlas Setup
1. Create a database user with `readWrite` permissions on the `apex-transit` database.
2. Under **Network Access**, allow your application server's outbound IP(s) (or VPC peering / Private Endpoint).
3. Copy the SRV connection string into `MONGODB_URI`:
   ```text
   mongodb+srv://<user>:<pass>@<cluster>.mongodb.net/apex-transit?retryWrites=true&w=majority
   ```
4. Run the idempotent seed script **once** against Atlas:
   ```bash
   npm run seed
   ```
5. Immediately sign in to `/admin` as the seeded Owner and **change the default password** / create separate Staff accounts. Remove `SEED_OWNER_PASSWORD` from production env once seeded.

---

## 3. Environment Variables (Required in Production)
Generate four distinct 32+ byte random secrets:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

| Variable | Example / Notes |
| :--- | :--- |
| `NODE_ENV` | `production` |
| `PORT` | `3000` (or platform-injected `PORT`) |
| `APP_BASE_URL` | `https://book.apextransit.example` (no trailing slash) |
| `TRUST_PROXY` | `1` when behind Nginx / Render / Railway / Cloudflare |
| `MONGODB_URI` | Atlas SRV replica set URI |
| `SESSION_SECRET` | 32+ byte random hex |
| `OTP_HASH_SECRET` | 32+ byte random hex |
| `QR_SIGNING_SECRET` | 32+ byte random hex |
| `TOKEN_HASH_SECRET` | 32+ byte random hex |
| `PAYSTACK_SECRET_KEY` | `sk_live_...` (or `sk_test_...` while testing) |
| `PAYSTACK_PUBLIC_KEY` | `pk_live_...` (or `pk_test_...` while testing) |
| `PAYSTACK_WEBHOOK_SECRET` | `whsec_...` from Paystack Developers > API Configuration (recommended for `Paystack-Signature` replay protection) |
| `PAYSTACK_CALLBACK_URL` | `https://book.apextransit.example/payment/callback` |
| `SMS_MODE` | `arkesel` (`dev` only for local dev) |
| `SMS_SENDER_ID` | `ApexTransit` (must match approved Sender ID) |
| `ARKESEL_API_KEY` | Live Arkesel API v2 key |
| `ARKESEL_SANDBOX` | `false` in production |
| `GOOGLE_MAPS_API_KEY` | *Optional* — enables the interactive Google Maps JS API on `/track`; without it, keyless Google Maps embeds are used |
| `SCHEDULER_ENABLED` | `true` (safe across restarts; keep on 1 primary instance or rely on idempotent MongoDB locks) |
| `SCHEDULER_INTERVAL_MS` | `45000` (45 seconds) |

---

## 4. Paystack Webhook Configuration
1. In the Paystack Dashboard, go to **Settings / Developers → API Keys & Webhooks**.
2. Set **Webhook URL** to:
   ```text
   https://book.apextransit.example/api/webhooks/paystack
   ```
3. Set **Callback URL** to:
   ```text
   https://book.apextransit.example/payment/callback
   ```
4. If your Paystack dashboard has **Webhook Signing Secret (`whsec_...`)** enabled, paste it into `PAYSTACK_WEBHOOK_SECRET`. The server verifies `Paystack-Signature` (with 300s timestamp replay guard) and also supports legacy `x-paystack-signature` using `PAYSTACK_SECRET_KEY`.
5. Make sure your reverse proxy forwards the **exact raw POST body** without altering whitespace or re-encoding JSON.

### Test-Mode End-to-End Verification Checklist
1. Deploy with `sk_test_...` / `pk_test_...` and `ARKESEL_SANDBOX=true` (or `SMS_MODE=dev`).
2. Search a trip on `/` → pick pickup/drop-off → verify phone via SMS code.
3. Choose **Pay Now** → complete Paystack Test MoMo / Card prompt.
4. Confirm redirect to `/payment/callback` → automatic move to `/seats/:token`.
5. Pick a seat → verify SMS log shows `payment_confirmed` and `ticket_issued`.
6. Open ticket view & download PDF → verify `₵` displays crisply with no black box.
7. Sign in to `/admin` → check in the ticket using its QR token → confirm duplicate scan is rejected (`409`).
8. Switch Paystack keys to `live` and `ARKESEL_SANDBOX=false` only after all steps pass.

---

## 5. Operations, Backups & Monitoring
- **Health check:** Monitor `GET /api/health` (returns `200 { ok: true }` when MongoDB is connected).
- **Backups:** Enable automated daily Atlas snapshots (M2+ / Cloud Backup).
- **Attention queue:** Review `/admin` → **Payments** daily for any `amount_mismatch` or `late_overbooked_refund_needed` records.
- **Failed SMS:** Review `/admin` → **SMS** for messages that exhausted automatic backoff retries (OTP failures are recorded with `lastError` and are not retried).
- **OTP never arrives on mobile:**
  1. Check `/admin` → **SMS**: if `provider=dev` and `status=simulated`, the server is running `SMS_MODE=dev` — set `SMS_MODE=arkesel`, `ARKESEL_API_KEY`, and `ARKESEL_SANDBOX=false` in the host's environment (e.g. Vercel Project Settings → Environment Variables) and redeploy.
  2. If `status=failed`, inspect `lastError`. `This Sender ID have Blocked By Administrator` or a rejected sender ID means the Arkesel Sender ID (`SMS_SENDER_ID`) still needs verification documents on the Arkesel dashboard. Check status via `GET https://sms.arkesel.com/api/v3/sender-ids/<SENDER_ID>/status` with the `api-key` header.
  3. Confirm the Arkesel account has SMS credits via `GET https://sms.arkesel.com/api/v2/clients/balance-details`.
- **Logs:** Never log secrets, Paystack secret keys, or OTP codes. Standard startup errors and unhandled exceptions go to stderr/stdout for your host's log aggregator.
- **Counter reconciliation:** If you ever suspect drift between `Trip.heldCount`/`bookedCount` and actual bookings, trigger `POST /api/admin/trips/:id/reconcile`.
