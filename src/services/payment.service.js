'use strict';

const mongoose = require('mongoose');
const { env } = require('../config/env');
const { Booking, Trip, Route, Payment, Ticket } = require('../models');
const { nextSequence } = require('../models/Counter');
const { AppError } = require('../middleware/errors');
const {
  generatePaymentRef,
  generateOpaqueToken,
  hmacSha256Hex,
  hmacSha512Hex,
  safeEqualHex,
} = require('../utils/crypto');
const {
  toAccraCompactDate,
  formatAccraDateTime,
  formatPesewas,
} = require('../utils/time');
const { expireOverdueHolds } = require('./booking.service');
const { sendSms } = require('./sms/sms.service');

const PAYSTACK_BASE_URL = 'https://api.paystack.co';
const WEBHOOK_TOLERANCE_SECONDS = 300;

// Injectable HTTP client for clean automated testing without monkey-patching global fetch
let httpClient = null;

function setPaystackClient(client) {
  httpClient = client;
}

function defaultPaystackClient() {
  return {
    async initializeTransaction(payload) {
      const response = await fetch(`${PAYSTACK_BASE_URL}/transaction/initialize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.status || !body.data) {
        throw new AppError(
          502,
          'PAYSTACK_INIT_FAILED',
          body.message || 'Could not start payment with Paystack. Please try again.'
        );
      }
      return body.data;
    },

    async verifyTransaction(reference) {
      const encoded = encodeURIComponent(reference);
      const response = await fetch(`${PAYSTACK_BASE_URL}/transaction/verify/${encoded}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
          Accept: 'application/json',
        },
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.status || !body.data) {
        throw new AppError(
          502,
          'PAYSTACK_VERIFY_FAILED',
          body.message || 'Could not verify payment with Paystack.'
        );
      }
      return body.data;
    },
  };
}

function getPaystackClient() {
  return httpClient || defaultPaystackClient();
}

/**
 * Validate Paystack webhook signature against the RAW request body Buffer.
 * Supports:
 *  1) Modern `Paystack-Signature` header (`t=<unix>,v1=<key_id>:<hmac>`) using PAYSTACK_WEBHOOK_SECRET (whsec_...)
 *  2) Legacy `x-paystack-signature` header (HMAC-SHA512 hex of rawBody) using PAYSTACK_SECRET_KEY
 */
function verifyPaystackWebhookSignature({
  rawBody,
  headers = {},
  secretKey = env.PAYSTACK_SECRET_KEY,
  webhookSecret = env.PAYSTACK_WEBHOOK_SECRET,
  nowEpochSec = Math.floor(Date.now() / 1000),
}) {
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    return { valid: false, reason: 'Missing raw body' };
  }
  const rawBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');

  // Lowercase lookup (Node HTTP lowercases all header keys)
  const modernSig = headers['paystack-signature'];
  const legacySig = headers['x-paystack-signature'];

  if (modernSig && webhookSecret) {
    const parts = String(modernSig).split(',').map((s) => s.trim());
    let timestamp = '';
    const v1Sigs = [];
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) continue;
      const key = part.slice(0, eqIdx).trim();
      const val = part.slice(eqIdx + 1).trim();
      if (key === 't') timestamp = val;
      if (key === 'v1' && val) v1Sigs.push(val);
    }

    const tsNum = Number.parseInt(timestamp, 10);
    if (!timestamp || Number.isNaN(tsNum)) {
      return { valid: false, reason: 'Invalid Paystack-Signature timestamp' };
    }
    if (Math.abs(nowEpochSec - tsNum) > WEBHOOK_TOLERANCE_SECONDS) {
      return { valid: false, reason: 'Webhook timestamp outside tolerance window' };
    }

    const signedPayload = Buffer.concat([
      Buffer.from(`${timestamp}.`, 'utf8'),
      rawBuf,
    ]);
    const expected = hmacSha512Hex(signedPayload, webhookSecret);
    const matched = v1Sigs.some((entry) => {
      const hashHex = entry.includes(':') ? entry.split(':').pop() : entry;
      return safeEqualHex(expected, hashHex);
    });
    return matched
      ? { valid: true, scheme: 'modern' }
      : { valid: false, reason: 'Invalid Paystack-Signature HMAC' };
  }

  if (legacySig && secretKey) {
    const expected = hmacSha512Hex(rawBuf, secretKey);
    const matched = safeEqualHex(expected, String(legacySig).trim());
    return matched
      ? { valid: true, scheme: 'legacy' }
      : { valid: false, reason: 'Invalid x-paystack-signature HMAC' };
  }

  return { valid: false, reason: 'Missing Paystack webhook signature header' };
}

/**
 * Fallback email required by Paystack API when passenger did not provide one.
 */
function resolvePaystackEmail(booking) {
  if (booking.email && booking.email.includes('@')) {
    return booking.email;
  }
  const digits = String(booking.phoneE164 || '').replace(/\D/g, '');
  return `${digits}@${env.PAYSTACK_FALLBACK_EMAIL_DOMAIN}`;
}

/**
 * Allocate unique ticket numbers APX-YYYYMMDD-NNN using the trip departure date.
 */
async function generateTicketNumber(departureAt, session) {
  const compactDate = toAccraCompactDate(departureAt);
  const seq = await nextSequence(`ticket:${compactDate}`, session);
  const padded = String(seq).padStart(3, '0');
  return `APX-${compactDate}-${padded}`;
}

/**
 * Initialize a Paystack transaction for a held booking or active reservation.
 * Amount strictly comes from the database (`booking.totalAmountPesewas`).
 */
async function initializePaystackPayment({ accessToken, now = new Date() }) {
  if (!accessToken || typeof accessToken !== 'string') {
    throw new AppError(400, 'INVALID_TOKEN', 'Booking link token is required.');
  }
  const accessTokenHash = hmacSha256Hex(accessToken, env.TOKEN_HASH_SECRET);
  const booking = await Booking.findOne({ accessTokenHash });
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  if (booking.status === 'paid') {
    throw new AppError(409, 'ALREADY_PAID', 'This booking has already been paid for.');
  }
  if (['cancelled', 'refund_pending', 'refunded', 'moved'].includes(booking.status)) {
    throw new AppError(400, 'BOOKING_NOT_PAYABLE', 'This booking is no longer payable.');
  }

  // Run expiry check for this trip so stale holds are cleanly marked expired
  await expireOverdueHolds({ tripId: booking.tripId, now, notify: true });
  const freshBooking = await Booking.findById(booking._id);
  if (freshBooking.status === 'expired' || freshBooking.holdExpiresAt <= now) {
    throw new AppError(
      410,
      'HOLD_EXPIRED',
      'Your hold has expired and the place was released. Please start a new booking.'
    );
  }

  const trip = await Trip.findById(freshBooking.tripId).lean();
  if (!trip || trip.status !== 'scheduled') {
    throw new AppError(400, 'TRIP_UNAVAILABLE', 'This trip is no longer available for payment.');
  }

  // Amount ALWAYS comes from DB record in integer pesewas
  const amountPesewas = freshBooking.totalAmountPesewas;
  const reference = generatePaymentRef();

  const payment = await Payment.create({
    reference,
    bookingId: freshBooking._id,
    tripId: freshBooking.tripId,
    provider: 'paystack',
    expectedAmountPesewas: amountPesewas,
    currency: 'GHS',
    status: 'initialized',
  });

  const callbackUrl = new URL(env.PAYSTACK_CALLBACK_URL || `${env.APP_BASE_URL}/payment/callback`);
  callbackUrl.searchParams.set('ref', reference);
  callbackUrl.searchParams.set('booking', accessToken);

  const client = getPaystackClient();
  let initData;
  try {
    initData = await client.initializeTransaction({
      email: resolvePaystackEmail(freshBooking),
      amount: amountPesewas,
      currency: 'GHS',
      channels: ['card', 'mobile_money'],
      reference,
      callback_url: callbackUrl.toString(),
      metadata: {
        custom_fields: [
          {
            display_name: 'Booking Ref',
            variable_name: 'booking_ref',
            value: freshBooking.bookingRef,
          },
          {
            display_name: 'Seats',
            variable_name: 'seat_count',
            value: String(freshBooking.seatCount),
          },
        ],
        booking_id: String(freshBooking._id),
        trip_id: String(freshBooking.tripId),
        cancel_action: `${env.APP_BASE_URL}/reservations/${accessToken}`,
      },
    });
  } catch (err) {
    payment.status = 'failed';
    payment.rawSummary = { initError: err.message };
    await payment.save();
    throw err;
  }

  payment.paystackAccessCode = initData.access_code || null;
  payment.authorizationUrl = initData.authorization_url || null;
  await payment.save();

  return {
    reference: payment.reference,
    authorizationUrl: initData.authorization_url,
    accessCode: initData.access_code,
    amountPesewas,
    currency: 'GHS',
  };
}

/**
 * Idempotently process a Paystack transaction payload (from webhook OR verify API).
 * Validates status, currency, amount (in pesewas), and reference.
 * Handles on-time payment, duplicate events, and late payments (honour if free, refund flag if full).
 */
async function processConfirmedPaystackData(txData, { webhookEventKey = null, now = new Date() } = {}) {
  if (!txData || !txData.reference) {
    throw new AppError(400, 'MISSING_REFERENCE', 'Payment reference is missing.');
  }

  const reference = String(txData.reference).trim();
  const existingPayment = await Payment.findOne({ reference });
  if (!existingPayment) {
    return { handled: false, reason: 'UNKNOWN_REFERENCE', reference };
  }

  // Fast idempotency check
  if (
    ['succeeded', 'manual_paid', 'late_overbooked_refund_needed', 'refunded'].includes(
      existingPayment.status
    )
  ) {
    return {
      handled: true,
      alreadyProcessed: true,
      outcome: existingPayment.status,
      reference,
      bookingId: String(existingPayment.bookingId),
    };
  }

  const txStatus = String(txData.status || '').toLowerCase();
  const txCurrency = String(txData.currency || '').toUpperCase();
  const txAmount = Number(txData.amount);
  const txChannel = txData.channel ? String(txData.channel) : null;
  const txId = txData.id ? String(txData.id) : null;

  const summary = {
    status: txStatus,
    amount: txAmount,
    currency: txCurrency,
    channel: txChannel,
    id: txId,
    paid_at: txData.paid_at || null,
  };

  if (txStatus !== 'success') {
    await Payment.updateOne(
      { _id: existingPayment._id, status: 'initialized' },
      {
        $set: {
          status: 'failed',
          paidCurrency: txCurrency || null,
          channel: txChannel,
          paystackTransactionId: txId,
          rawSummary: summary,
        },
      }
    );
    return { handled: true, outcome: 'failed', reference };
  }

  // Strict currency & amount check (NEVER confirm on mismatch!)
  if (txCurrency !== 'GHS' || !Number.isInteger(txAmount) || txAmount !== existingPayment.expectedAmountPesewas) {
    await Payment.updateOne(
      { _id: existingPayment._id, status: { $in: ['initialized', 'failed'] } },
      {
        $set: {
          status: 'amount_mismatch',
          paidAmountPesewas: Number.isInteger(txAmount) ? txAmount : null,
          paidCurrency: txCurrency || null,
          channel: txChannel,
          paystackTransactionId: txId,
          webhookEventKey,
          needsAttention: true,
          attentionReason: `Expected ${existingPayment.expectedAmountPesewas} GHS pesewas, received ${txAmount} ${txCurrency}.`,
          rawSummary: summary,
        },
      }
    );
    return {
      handled: true,
      outcome: 'amount_mismatch',
      reference,
      needsAttention: true,
    };
  }

  const session = await mongoose.startSession();
  let outcome = null;
  let seatSelectToken = null;
  let bookingDoc = null;
  let tripDoc = null;
  let routeDoc = null;
  let alreadyProcessed = false;

  try {
    await session.withTransaction(async () => {
      // Lock payment row inside transaction for strict idempotency across parallel webhook + verify calls
      const payment = await Payment.findOneAndUpdate(
        {
          _id: existingPayment._id,
          status: { $in: ['initialized', 'failed'] },
        },
        {
          $set: {
            paidAmountPesewas: txAmount,
            paidCurrency: txCurrency,
            channel: txChannel,
            paystackTransactionId: txId,
            webhookEventKey,
            paidAt: txData.paid_at ? new Date(txData.paid_at) : now,
            rawSummary: summary,
          },
        },
        { new: true, session }
      );

      if (!payment) {
        alreadyProcessed = true;
        return;
      }

      bookingDoc = await Booking.findById(payment.bookingId).session(session);
      if (!bookingDoc) {
        payment.status = 'late_overbooked_refund_needed';
        payment.needsAttention = true;
        payment.attentionReason = 'Booking record missing for paid transaction.';
        await payment.save({ session });
        outcome = 'late_overbooked_refund_needed';
        return;
      }

      // If another payment reference already paid this booking, flag duplicate payment for refund!
      if (bookingDoc.status === 'paid') {
        payment.status = 'late_overbooked_refund_needed';
        payment.needsAttention = true;
        payment.attentionReason = `Duplicate payment received for already-paid booking ${bookingDoc.bookingRef}.`;
        await payment.save({ session });
        outcome = 'late_overbooked_refund_needed';
        return;
      }

      tripDoc = await Trip.findById(bookingDoc.tripId).session(session);
      routeDoc = tripDoc ? await Route.findById(tripDoc.routeId).session(session) : null;

      const qty = bookingDoc.seatCount;
      let securedCapacity = false;

      if (bookingDoc.status === 'pending_payment' || bookingDoc.status === 'reserved') {
        // On-time payment: atomically convert heldCount -> bookedCount
        const updatedTrip = await Trip.findOneAndUpdate(
          { _id: bookingDoc.tripId, heldCount: { $gte: qty } },
          { $inc: { heldCount: -qty, bookedCount: qty } },
          { new: true, session }
        );

        if (updatedTrip) {
          securedCapacity = true;
          tripDoc = updatedTrip;
        } else {
          // Edge case: hold counter drifted; try claiming capacity directly
          const fallbackTrip = await Trip.findOneAndUpdate(
            {
              _id: bookingDoc.tripId,
              status: 'scheduled',
              $expr: { $lte: [{ $add: ['$heldCount', '$bookedCount', qty] }, '$capacity'] },
            },
            { $inc: { bookedCount: qty } },
            { new: true, session }
          );
          if (fallbackTrip) {
            securedCapacity = true;
            tripDoc = fallbackTrip;
          }
        }
      } else if (bookingDoc.status === 'expired') {
        // Late payment: honour ONLY if trip is still scheduled and has enough free places
        const lateTrip = await Trip.findOneAndUpdate(
          {
            _id: bookingDoc.tripId,
            status: 'scheduled',
            $expr: { $lte: [{ $add: ['$heldCount', '$bookedCount', qty] }, '$capacity'] },
          },
          { $inc: { bookedCount: qty } },
          { new: true, session }
        );
        if (lateTrip) {
          securedCapacity = true;
          tripDoc = lateTrip;
        }
      }

      if (!securedCapacity) {
        // Trip is full or cancelled -> flag payment for refund & alert admin
        payment.status = 'late_overbooked_refund_needed';
        payment.needsAttention = true;
        payment.attentionReason =
          bookingDoc.status === 'expired'
            ? `Late payment arrived after hold expired and trip is full (${qty} seat(s) needed).`
            : `Trip unavailable or full when payment arrived (${bookingDoc.status}).`;
        await payment.save({ session });

        bookingDoc.status = 'refund_pending';
        bookingDoc.notes = `${bookingDoc.notes ? `${bookingDoc.notes} ` : ''}Payment ${reference} flagged for refund.`;
        await bookingDoc.save({ session });
        outcome = 'late_overbooked_refund_needed';
        return;
      }

      // Payment succeeded & capacity secured! Generate seat-selection token + unassigned Ticket docs
      seatSelectToken = generateOpaqueToken(32);
      const seatSelectTokenHash = hmacSha256Hex(seatSelectToken, env.TOKEN_HASH_SECRET);
      const isLateHonoured = bookingDoc.status === 'expired';

      payment.status = 'succeeded';
      if (isLateHonoured) {
        payment.attentionNote = 'Late payment honoured (capacity was available).';
      }
      await payment.save({ session });

      bookingDoc.status = 'paid';
      bookingDoc.paidAt = payment.paidAt || now;
      bookingDoc.seatSelectTokenHash = seatSelectTokenHash;
      await bookingDoc.save({ session });

      // Create 1 unassigned Ticket per seat in the booking
      for (let i = 0; i < qty; i += 1) {
        const ticketNumber = await generateTicketNumber(tripDoc.departureAt, session);
        const viewToken = generateOpaqueToken(32);
        const viewTokenHash = hmacSha256Hex(viewToken, env.TOKEN_HASH_SECRET);
        await Ticket.create(
          [
            {
              ticketNumber,
              bookingId: bookingDoc._id,
              tripId: tripDoc._id,
              routeId: bookingDoc.routeId,
              pickupStopId: bookingDoc.pickupStopId,
              dropoffStopId: bookingDoc.dropoffStopId,
              passengerName: bookingDoc.contactName,
              phoneE164: bookingDoc.phoneE164,
              seatLabel: null,
              amountPesewas: bookingDoc.unitFarePesewas,
              status: 'active',
              viewTokenHash,
            },
          ],
          { session }
        );
      }

      outcome = 'succeeded';
    });
  } finally {
    await session.endSession();
  }

  if (alreadyProcessed) {
    return {
      handled: true,
      alreadyProcessed: true,
      outcome: 'already_processed',
      reference,
      bookingId: String(existingPayment.bookingId),
    };
  }

  // Send idempotent SMS notifications outside the DB transaction
  if (outcome === 'succeeded' && bookingDoc && seatSelectToken) {
    const routeName = routeDoc ? routeDoc.name : 'your trip';
    const depLabel = tripDoc ? formatAccraDateTime(tripDoc.departureAt) : '';
    const amountLabel = formatPesewas(bookingDoc.totalAmountPesewas);
    const seatLink = `${env.APP_BASE_URL}/seats/${seatSelectToken}`;
    const msg = `Apex Transit: Payment confirmed (${amountLabel}, ref ${bookingDoc.bookingRef}) for ${routeName}${depLabel ? ` on ${depLabel}` : ''}. Pick your ${bookingDoc.seatCount} seat(s) now: ${seatLink}`;

    await sendSms({
      idempotencyKey: `booking:${bookingDoc._id}:payment_confirmed`,
      type: 'payment_confirmed',
      bookingId: bookingDoc._id,
      tripId: bookingDoc.tripId,
      to: bookingDoc.phoneE164,
      message: msg,
    });
  } else if (outcome === 'late_overbooked_refund_needed' && bookingDoc) {
    const amountLabel = formatPesewas(txAmount);
    const msg = `Apex Transit: We received your payment of ${amountLabel} (ref ${reference}), but your hold for ${bookingDoc.bookingRef} expired and the bus is now full. Our team has been alerted to arrange your refund promptly.`;

    await sendSms({
      idempotencyKey: `payment:${reference}:late_payment_refund`,
      type: 'late_payment_refund',
      bookingId: bookingDoc._id,
      tripId: bookingDoc.tripId,
      to: bookingDoc.phoneE164,
      message: msg,
    });
  }

  return {
    handled: true,
    alreadyProcessed: false,
    outcome,
    reference,
    bookingId: bookingDoc ? String(bookingDoc._id) : null,
    seatSelectToken,
  };
}

/**
 * Verify a transaction directly with Paystack API and process fulfillment idempotently.
 */
async function verifyPaystackPayment(reference) {
  if (!reference || typeof reference !== 'string') {
    throw new AppError(400, 'INVALID_REFERENCE', 'Payment reference is required.');
  }
  const payment = await Payment.findOne({ reference: reference.trim() }).lean();
  if (!payment) {
    throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment reference not found.');
  }

  const client = getPaystackClient();
  const txData = await client.verifyTransaction(reference.trim());
  const result = await processConfirmedPaystackData(txData);

  const refreshed = await Payment.findById(payment._id).lean();
  const booking = await Booking.findById(payment.bookingId).lean();

  return {
    ...result,
    paymentStatus: refreshed ? refreshed.status : null,
    bookingStatus: booking ? booking.status : null,
    bookingRef: booking ? booking.bookingRef : null,
  };
}

module.exports = {
  setPaystackClient,
  verifyPaystackWebhookSignature,
  resolvePaystackEmail,
  initializePaystackPayment,
  processConfirmedPaystackData,
  verifyPaystackPayment,
  generateTicketNumber,
};
