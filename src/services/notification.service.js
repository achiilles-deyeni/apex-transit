'use strict';

const { env } = require('../config/env');
const { Booking, Ticket, Trip, Route, Stop } = require('../models');
const { formatAccraDateShort, formatAccraTime, formatAccraDateTime } = require('../utils/time');
const { sendSms } = require('./sms/sms.service');

/**
 * Send "reservation expiring in 3 hours" SMS once per active reservation.
 */
async function sendExpiringReservationWarnings({ now = new Date() } = {}) {
  const threeHoursAhead = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  const candidates = await Booking.find({
    status: 'reserved',
    bookingType: 'reservation',
    expiring3hNotifiedAt: null,
    holdExpiresAt: { $gt: now, $lte: threeHoursAhead },
  })
    .populate('tripId', 'routeId departureAt')
    .populate('routeId', 'name')
    .limit(100)
    .lean();

  let sent = 0;
  for (const b of candidates) {
    const routeName = (b.routeId && b.routeId.name) || 'your trip';
    const expiryLabel = formatAccraDateTime(b.holdExpiresAt);
    const msg = `Apex Transit: Reminder — your reservation ${b.bookingRef} (${b.seatCount} seat${b.seatCount > 1 ? 's' : ''}) for ${routeName} expires at ${expiryLabel}. Pay now via your reservation link or visit ${env.APP_BASE_URL}/bookings/lookup to keep your place.`;

    const res = await sendSms({
      idempotencyKey: `booking:${b._id}:reservation_expiring_3h`,
      type: 'reservation_expiring_3h',
      bookingId: b._id,
      tripId: b.tripId ? b.tripId._id : null,
      to: b.phoneE164,
      message: msg,
    });

    await Booking.updateOne(
      { _id: b._id, expiring3hNotifiedAt: null },
      { $set: { expiring3hNotifiedAt: now } }
    );
    if (!res.duplicate) sent += 1;
  }

  return { sent };
}

/**
 * Send 24-hour and 2-hour departure reminders to paid passengers on upcoming trips.
 */
async function sendTripDepartureReminders({ now = new Date() } = {}) {
  const windows = [
    {
      field: 'reminder24hSentAt',
      type: 'trip_reminder_24h',
      maxAheadMs: 24 * 60 * 60 * 1000,
      minAheadMs: 2 * 60 * 60 * 1000,
      label: 'tomorrow / within 24 hours',
    },
    {
      field: 'reminder2hSentAt',
      type: 'trip_reminder_2h',
      maxAheadMs: 2 * 60 * 60 * 1000,
      minAheadMs: 0,
      label: 'in about 2 hours',
    },
  ];

  const summary = { reminder24h: 0, reminder2h: 0 };

  for (const win of windows) {
    const minDate = new Date(now.getTime() + win.minAheadMs);
    const maxDate = new Date(now.getTime() + win.maxAheadMs);

    const trips = await Trip.find({
      status: 'scheduled',
      [win.field]: null,
      departureAt: { $gt: minDate, $lte: maxDate },
    })
      .populate('routeId', 'name')
      .lean();

    for (const trip of trips) {
      const bookings = await Booking.find({
        tripId: trip._id,
        status: 'paid',
      })
        .populate('pickupStopId', 'name')
        .lean();

      const ticketDocs = await Ticket.find({
        tripId: trip._id,
        status: 'active',
      })
        .select('bookingId ticketNumber seatLabel')
        .lean();

      const ticketsByBooking = new Map();
      for (const t of ticketDocs) {
        const key = String(t.bookingId);
        if (!ticketsByBooking.has(key)) ticketsByBooking.set(key, []);
        ticketsByBooking.get(key).push(t);
      }

      const routeName = (trip.routeId && trip.routeId.name) || 'Apex Transit';
      const dateStr = formatAccraDateShort(trip.departureAt);
      const timeStr = formatAccraTime(trip.departureAt);

      for (const b of bookings) {
        const list = ticketsByBooking.get(String(b._id)) || [];
        const seatSummary = list
          .map((t) => `${t.ticketNumber} (${t.seatLabel ? `Seat ${t.seatLabel}` : 'seat pending'})`)
          .join(', ');
        const pickup = (b.pickupStopId && b.pickupStopId.name) || 'your pickup stop';
        const msg = `Apex Transit: Reminder — your ${routeName} bus departs ${win.label} (${dateStr}, ${timeStr} GMT) from ${pickup}. ${seatSummary}. Please arrive 30 minutes early.`;

        const res = await sendSms({
          idempotencyKey: `booking:${b._id}:${win.type}`,
          type: win.type,
          bookingId: b._id,
          tripId: trip._id,
          to: b.phoneE164,
          message: msg,
        });

        if (!res.duplicate) {
          if (win.type === 'trip_reminder_24h') summary.reminder24h += 1;
          else summary.reminder2h += 1;
        }
      }

      await Trip.updateOne(
        { _id: trip._id, [win.field]: null },
        { $set: { [win.field]: now } }
      );
    }
  }

  return summary;
}

/**
 * Notify active passengers (paid & reserved) of a schedule change or trip cancellation.
 */
async function notifyTripScheduleChange({ tripId, eventId, customMessage }) {
  const trip = await Trip.findById(tripId).lean();
  if (!trip) return { sent: 0 };

  const route = await Route.findById(trip.routeId).lean();
  const routeName = route ? route.name : 'your trip';
  const bookings = await Booking.find({
    tripId: trip._id,
    status: { $in: ['paid', 'reserved'] },
  }).lean();

  const seenPhones = new Set();
  let sent = 0;
  for (const b of bookings) {
    const keyPhone = b.phoneE164;
    if (seenPhones.has(keyPhone)) continue;
    seenPhones.add(keyPhone);

    const msg = `Apex Transit Update (${routeName}): ${customMessage}`;
    const res = await sendSms({
      idempotencyKey: `trip:${trip._id}:event:${eventId}:${keyPhone}`,
      type: 'schedule_change_or_cancellation',
      bookingId: b._id,
      tripId: trip._id,
      to: keyPhone,
      message: msg,
    });
    if (!res.duplicate) sent += 1;
  }

  return { sent };
}

/**
 * Send a bulk announcement SMS to passengers on a trip (admin action).
 */
async function sendBulkTripSms({ tripId, message, batchId, audience = 'paid' }) {
  const statuses =
    audience === 'all_active'
      ? ['paid', 'reserved']
      : audience === 'reserved'
        ? ['reserved']
        : ['paid'];

  const bookings = await Booking.find({
    tripId,
    status: { $in: statuses },
  }).lean();

  const seenPhones = new Set();
  let queued = 0;
  let failed = 0;

  for (const b of bookings) {
    if (seenPhones.has(b.phoneE164)) continue;
    seenPhones.add(b.phoneE164);

    const res = await sendSms({
      idempotencyKey: `bulk:${tripId}:${batchId}:${b.phoneE164}`,
      type: 'admin_bulk',
      bookingId: b._id,
      tripId,
      to: b.phoneE164,
      message: `Apex Transit: ${message}`,
    });
    if (res.error) failed += 1;
    else if (!res.duplicate) queued += 1;
  }

  return { recipients: seenPhones.size, sent: queued, failed };
}

module.exports = {
  sendExpiringReservationWarnings,
  sendTripDepartureReminders,
  notifyTripScheduleChange,
  sendBulkTripSms,
};
