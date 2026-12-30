'use strict';

const mongoose = require('mongoose');
const { env } = require('../config/env');
const {
  Trip,
  Route,
  Stop,
  Booking,
  Ticket,
  Setting,
} = require('../models');
const { AppError } = require('../middleware/errors');
const {
  generateBookingRef,
  generateOpaqueToken,
  hmacSha256Hex,
} = require('../utils/crypto');
const { formatAccraDateTime, formatPesewas } = require('../utils/time');
const { sendSms } = require('./sms/sms.service');
const {
  getSharedBus,
  claimCapacity,
  releaseCapacity,
  syncSharedBusCounters,
} = require('./capacity.service');

async function getGlobalSettings() {
  const doc = await Setting.findOne({ key: 'global' }).lean();
  if (doc) return doc;
  return {
    key: 'global',
    checkoutHoldMinutes: env.DEFAULT_CHECKOUT_HOLD_MINUTES,
    reservationHours: env.DEFAULT_RESERVATION_HOURS,
    defaultSeatCutoffMinutes: env.DEFAULT_SEAT_CUTOFF_MINUTES,
    defaultBookingCloseMinutes: env.DEFAULT_BOOKING_CLOSE_MINUTES,
    maxSeatsPerBooking: env.DEFAULT_MAX_SEATS_PER_BOOKING,
    senderId: env.SMS_SENDER_ID,
    freePerksText: 'Free luggage and snacks included on every Apex Transit trip.',
    supportContacts: [],
  };
}

/**
 * Validate pickup and drop-off stops belong to the route, are active,
 * allow pickup/drop-off respectively, and drop-off comes strictly after pickup.
 */
function validateRouteStops(route, pickupStopId, dropoffStopId) {
  if (!route || !route.isActive) {
    throw new AppError(404, 'ROUTE_INACTIVE', 'Selected route is not available.');
  }

  const pId = String(pickupStopId);
  const dId = String(dropoffStopId);
  if (pId === dId) {
    throw new AppError(400, 'INVALID_STOPS', 'Pickup and drop-off stops must be different.');
  }

  const pickupEntry = (route.stops || []).find(
    (s) => String(s.stopId) === pId && s.isActive && s.canPickup
  );
  if (!pickupEntry) {
    throw new AppError(400, 'INVALID_PICKUP', 'Selected pickup point is not available on this route.');
  }

  const dropoffEntry = (route.stops || []).find(
    (s) => String(s.stopId) === dId && s.isActive && s.canDropoff
  );
  if (!dropoffEntry) {
    throw new AppError(400, 'INVALID_DROPOFF', 'Selected drop-off point is not available on this route.');
  }

  if (dropoffEntry.order <= pickupEntry.order) {
    throw new AppError(400, 'STOP_ORDER_INVALID', 'Drop-off stop must come after the pickup stop.');
  }

  return { pickupEntry, dropoffEntry };
}

/**
 * Release all expired holds/reservations atomically and idempotently.
 * Safe across server restarts and concurrent workers. Does NOT depend on MongoDB TTL indexes.
 */
async function expireOverdueHolds({ tripId = null, now = new Date(), notify = true } = {}) {
  const filter = {
    status: { $in: ['pending_payment', 'reserved'] },
    holdExpiresAt: { $lte: now },
  };
  if (tripId) {
    filter.tripId = tripId;
  }

  const overdue = await Booking.find(filter)
    .select('_id tripId seatCount bookingType phoneE164 bookingRef')
    .sort({ holdExpiresAt: 1 })
    .limit(200)
    .lean();

  let expiredCount = 0;
  let releasedPlaces = 0;
  const newlyExpiredReservations = [];

  for (const candidate of overdue) {
    const session = await mongoose.startSession();
    try {
      let transitioned = null;
      await session.withTransaction(async () => {
        transitioned = await Booking.findOneAndUpdate(
          {
            _id: candidate._id,
            status: { $in: ['pending_payment', 'reserved'] },
            holdExpiresAt: { $lte: now },
          },
          { $set: { status: 'expired' } },
          { new: true, session }
        );

        if (!transitioned) return;

        // Release capacity strictly once per transitioned booking (shared bus + trip)
        const tripForBus = await Trip.findById(transitioned.tripId)
          .select('busId')
          .session(session);
        if (tripForBus) {
          await releaseCapacity({
            busId: tripForBus.busId,
            tripId: transitioned.tripId,
            qty: transitioned.seatCount,
            field: 'heldCount',
            session,
          });
        }
      });

      if (transitioned) {
        expiredCount += 1;
        releasedPlaces += transitioned.seatCount;
        if (transitioned.bookingType === 'reservation') {
          newlyExpiredReservations.push(transitioned);
        }
      }
    } finally {
      await session.endSession();
    }
  }

  if (notify && newlyExpiredReservations.length > 0) {
    for (const resv of newlyExpiredReservations) {
      const trip = await Trip.findById(resv.tripId).populate('routeId', 'name').lean();
      const routeName = (trip && trip.routeId && trip.routeId.name) || 'your trip';
      const depLabel = trip ? formatAccraDateTime(trip.departureAt) : '';
      const msg = `Apex Transit: Your reservation ${resv.bookingRef} (${resv.seatCount} seat${resv.seatCount > 1 ? 's' : ''}) for ${routeName}${depLabel ? ` on ${depLabel}` : ''} has expired and the place(s) were released. Visit ${env.APP_BASE_URL} to rebook.`;

      await sendSms({
        idempotencyKey: `booking:${resv._id}:reservation_expired`,
        type: 'reservation_expired',
        bookingId: resv._id,
        tripId: resv.tripId,
        to: resv.phoneE164,
        message: msg,
      });

      await Booking.updateOne(
        { _id: resv._id, expiredNotifiedAt: null },
        { $set: { expiredNotifiedAt: new Date() } }
      );
    }
  }

  return { expiredCount, releasedPlaces };
}

/**
 * Recompute and correct Trip.heldCount & Trip.bookedCount from source-of-truth Booking docs.
 */
async function reconcileTripCounters(tripId) {
  const agg = await Booking.aggregate([
    { $match: { tripId: new mongoose.Types.ObjectId(String(tripId)) } },
    {
      $group: {
        _id: '$status',
        totalSeats: { $sum: '$seatCount' },
      },
    },
  ]);

  let held = 0;
  let booked = 0;
  for (const row of agg) {
    if (row._id === 'pending_payment' || row._id === 'reserved') held += row.totalSeats;
    if (row._id === 'paid') booked += row.totalSeats;
  }

  const trip = await Trip.findById(tripId);
  if (!trip) return null;
  const changed = trip.heldCount !== held || trip.bookedCount !== booked;
  if (changed) {
    const before = { heldCount: trip.heldCount, bookedCount: trip.bookedCount };
    trip.heldCount = held;
    trip.bookedCount = booked;
    await trip.save();
    await syncSharedBusCounters();
    return { tripId: String(tripId), changed: true, before, after: { heldCount: held, bookedCount: booked } };
  }
  return { tripId: String(tripId), changed: false, heldCount: held, bookedCount: booked };
}

/**
 * Atomically create a 15-min checkout hold (`pay_now`) or 24-hour reservation (`reservation`).
 * Uses a MongoDB transaction + conditional Trip counter update so capacity can NEVER be exceeded.
 */
async function createHoldOrReservation({
  tripId,
  pickupStopId,
  dropoffStopId,
  contactName,
  phoneE164,
  email = '',
  emergencyContact = null,
  seatCount = 1,
  bookingType,
  now = new Date(),
  notify = true,
}) {
  if (!['pay_now', 'reservation'].includes(bookingType)) {
    throw new AppError(400, 'INVALID_BOOKING_TYPE', 'Choose either pay_now or reservation.');
  }

  const settings = await getGlobalSettings();
  const maxSeats = settings.maxSeatsPerBooking || 6;
  const qty = Number(seatCount);
  if (!Number.isInteger(qty) || qty < 1 || qty > maxSeats) {
    throw new AppError(400, 'INVALID_SEAT_COUNT', `You can book between 1 and ${maxSeats} seat(s) per booking.`);
  }

  // Lazy expiry sweep ensures freed capacity is available immediately
  await expireOverdueHolds({ tripId, now, notify });

  const accessToken = generateOpaqueToken(32);
  const accessTokenHash = hmacSha256Hex(accessToken, env.TOKEN_HASH_SECRET);
  const bookingRef = generateBookingRef();

  const session = await mongoose.startSession();
  let createdBooking = null;
  let tripDoc = null;
  let routeDoc = null;

  try {
    await session.withTransaction(async () => {
      tripDoc = await Trip.findById(tripId).session(session);
      if (!tripDoc) {
        throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
      }
      if (tripDoc.status !== 'scheduled') {
        throw new AppError(400, 'TRIP_UNAVAILABLE', 'This trip is no longer accepting bookings.');
      }
      if (tripDoc.bookingClosesAt <= now || tripDoc.departureAt <= now) {
        throw new AppError(400, 'BOOKING_CLOSED', 'Booking has closed for this trip.');
      }

      routeDoc = await Route.findById(tripDoc.routeId).session(session);
      validateRouteStops(routeDoc, pickupStopId, dropoffStopId);

      // Compute hold expiry capped at trip.bookingClosesAt
      const holdMs =
        bookingType === 'reservation'
          ? (settings.reservationHours || 24) * 60 * 60 * 1000
          : (settings.checkoutHoldMinutes || 15) * 60 * 1000;
      const desiredExpiry = new Date(now.getTime() + holdMs);
      const holdExpiresAt =
        desiredExpiry < tripDoc.bookingClosesAt ? desiredExpiry : tripDoc.bookingClosesAt;

      if (holdExpiresAt <= now) {
        throw new AppError(400, 'BOOKING_CLOSED', 'Booking has closed for this trip.');
      }

      // Check existing active reservation first for crisp error message (DB unique index is the hard guarantee)
      if (bookingType === 'reservation') {
        const existing = await Booking.findOne({
          tripId: tripDoc._id,
          phoneE164,
          status: 'reserved',
          holdExpiresAt: { $gt: now },
        }).session(session);
        if (existing) {
          throw new AppError(
            409,
            'DUPLICATE_RESERVATION',
            'You already have an active reservation on this trip for this phone number.'
          );
        }
      }

      // ATOMIC conditional capacity claim on the single shared bus (never read-then-write!)
      const bus = await getSharedBus({ session });
      const reservedBus = await claimCapacity({
        busId: bus._id,
        tripId: tripDoc._id,
        qty,
        field: 'heldCount',
        session,
      });

      if (!reservedBus) {
        throw new AppError(
          409,
          'TRIP_FULL',
          qty === 1
            ? 'Sorry, the last place on the bus was just taken.'
            : `Sorry, there are fewer than ${qty} places left on the bus.`
        );
      }
      const reservedTrip = await Trip.findById(tripDoc._id).session(session);

      const [doc] = await Booking.create(
        [
          {
            bookingRef,
            tripId: tripDoc._id,
            routeId: routeDoc._id,
            pickupStopId,
            dropoffStopId,
            contactName: contactName.trim(),
            phoneE164,
            email: (email || '').trim().toLowerCase(),
            emergencyContact: emergencyContact || null,
            seatCount: qty,
            unitFarePesewas: tripDoc.farePesewas,
            totalAmountPesewas: qty * tripDoc.farePesewas,
            bookingType,
            status: bookingType === 'reservation' ? 'reserved' : 'pending_payment',
            holdExpiresAt,
            accessTokenHash,
          },
        ],
        { session }
      );

      createdBooking = doc;
      tripDoc = reservedTrip;
    });
  } catch (err) {
    if (err && err.code === 11000 && String(err.message).includes('uniq_active_reservation_per_phone_trip')) {
      throw new AppError(
        409,
        'DUPLICATE_RESERVATION',
        'You already have an active reservation on this trip for this phone number.'
      );
    }
    throw err;
  } finally {
    await session.endSession();
  }

  if (notify && bookingType === 'reservation') {
    const expiryLabel = formatAccraDateTime(createdBooking.holdExpiresAt);
    const totalLabel = formatPesewas(createdBooking.totalAmountPesewas);
    const link = `${env.APP_BASE_URL}/reservations/${accessToken}`;
    const msg = `Apex Transit: Reservation ${createdBooking.bookingRef} confirmed (${qty} seat${qty > 1 ? 's' : ''}, ${totalLabel}) on ${routeDoc.name}. Pay before ${expiryLabel} or your place will be released: ${link}`;

    await sendSms({
      idempotencyKey: `booking:${createdBooking._id}:reservation_created`,
      type: 'reservation_created',
      bookingId: createdBooking._id,
      tripId: tripDoc._id,
      to: phoneE164,
      message: msg,
    });
  }

  return { booking: createdBooking, accessToken, trip: tripDoc, route: routeDoc };
}

async function listAvailableTrips({
  routeId = null,
  from = null,
  destination = null,
  date = null,
  limit = 0,
  now = new Date(),
} = {}) {
  // Lazily expire holds for matching scheduled trips
  const query = {
    status: 'scheduled',
    departureAt: { $gt: now },
  };
  if (routeId) query.routeId = routeId;
  if (date) query.departureDate = date;

  // From/Destination filter: match against the route's ordered stop points
  // (the same stops that populate the homepage dropdowns).
  if (from || destination) {
    const [routes, stopDocs] = await Promise.all([
      Route.find({ isActive: true }).lean(),
      Stop.find({ isActive: true }).select('name').lean(),
    ]);
    const stopNames = new Map(stopDocs.map((s) => [String(s._id), String(s.name).trim().toLowerCase()]));
    const fromName = from ? String(from).trim().toLowerCase() : null;
    const destName = destination ? String(destination).trim().toLowerCase() : null;

    const matchingIds = routes
      .filter((route) => {
        const ordered = (route.stops || [])
          .filter((rs) => rs.isActive !== false && stopNames.has(String(rs.stopId)))
          .map((rs) => ({
            name: stopNames.get(String(rs.stopId)),
            order: rs.order,
            canPickup: rs.canPickup,
            canDropoff: rs.canDropoff,
          }))
          .sort((a, b) => a.order - b.order);

        if (ordered.length > 0) {
          const fromIdx = fromName
            ? ordered.findIndex((s) => s.name === fromName && s.canPickup !== false)
            : 0;
          const destIdx = destName
            ? ordered.findIndex((s) => s.name === destName && s.canDropoff !== false)
            : ordered.length - 1;
          if (fromName && fromIdx === -1) return false;
          if (destName && destIdx === -1) return false;
          return fromIdx < destIdx;
        }

        // Fallback for legacy routes without explicit stop sequences
        const origin = String(route.origin || '').trim().toLowerCase();
        const dest = String(route.destination || '').trim().toLowerCase();
        if (fromName && fromName !== origin) return false;
        if (destName && destName !== dest) return false;
        return !(fromName && destName && fromName === destName);
      })
      .map((r) => String(r._id));

    if (matchingIds.length === 0) return [];
    if (routeId) {
      if (!matchingIds.includes(String(routeId))) return [];
    } else {
      query.routeId = { $in: matchingIds };
    }
  }

  await expireOverdueHolds({ now, notify: true });

  const [trips, stopDocs, bus] = await Promise.all([
    Trip.find(query)
      .populate('routeId', 'name code origin destination stops isActive')
      .populate('busId', 'name capacity')
      .sort({ departureAt: 1 })
      .lean(),
    Stop.find({ isActive: true }).lean(),
    getSharedBus(),
  ]);
  const stopMap = new Map(stopDocs.map((s) => [String(s._id), s]));
  // Single bus serves every route: all trips share the same available seat pool.
  const remaining = Math.max(0, bus.capacity - bus.heldCount - bus.bookedCount);

  const mapped = trips
    .filter((t) => t.routeId && t.routeId.isActive)
    .map((t) => {
      const stops = (t.routeId.stops || [])
        .filter((s) => s.isActive && stopMap.has(String(s.stopId)))
        .sort((a, b) => a.order - b.order)
        .map((s) => {
          const st = stopMap.get(String(s.stopId));
          return {
            stopId: String(st._id),
            name: st.name,
            landmark: st.landmark || '',
            order: s.order,
            canPickup: s.canPickup,
            canDropoff: s.canDropoff,
          };
        });

      return {
        _id: String(t._id),
        routeId: String(t.routeId._id),
        routeName: t.routeId.name,
        routeCode: t.routeId.code,
        origin: t.routeId.origin,
        destination: t.routeId.destination,
        busName: bus.name,
        busCount: bus.busCount,
        seatsPerBus: bus.seatsPerBus,
        departureDate: t.departureDate,
        departureTime: t.departureTime,
        departureAt: t.departureAt,
        bookingClosesAt: t.bookingClosesAt,
        seatSelectionCutoffAt: t.seatSelectionCutoffAt,
        bookingOpen: t.bookingClosesAt > now && remaining > 0,
        farePesewas: t.farePesewas,
        fareFormatted: formatPesewas(t.farePesewas),
        capacity: bus.capacity,
        heldCount: t.heldCount,
        bookedCount: t.bookedCount,
        remainingPlaces: remaining,
        availableSeats: remaining,
        delayNote: t.delayNote || '',
        stops,
      };
    });

  const safeLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 0;
  const limited = safeLimit > 0 ? mapped.slice(0, safeLimit) : mapped;
  return {
    trips: limited,
    totalCount: mapped.length,
    limitApplied: safeLimit > 0 && mapped.length > limited.length ? safeLimit : 0,
  };
}

async function getTripDetails(tripId, now = new Date()) {
  if (!mongoose.Types.ObjectId.isValid(tripId)) {
    throw new AppError(400, 'INVALID_TRIP_ID', 'Invalid trip identifier.');
  }

  await expireOverdueHolds({ tripId, now, notify: true });

  const [trip, bus] = await Promise.all([
    Trip.findById(tripId)
      .populate('routeId', 'name code origin destination stops isActive')
      .populate('busId', 'name capacity')
      .lean(),
    getSharedBus(),
  ]);

  if (!trip || !trip.routeId) {
    throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
  }

  const stopIds = (trip.routeId.stops || []).map((s) => s.stopId);
  const stopDocs = await Stop.find({ _id: { $in: stopIds }, isActive: true }).lean();
  const stopMap = new Map(stopDocs.map((s) => [String(s._id), s]));

  const stops = (trip.routeId.stops || [])
    .filter((s) => s.isActive && stopMap.has(String(s.stopId)))
    .sort((a, b) => a.order - b.order)
    .map((s) => {
      const st = stopMap.get(String(s.stopId));
      return {
        stopId: String(st._id),
        name: st.name,
        landmark: st.landmark || '',
        order: s.order,
        canPickup: s.canPickup,
        canDropoff: s.canDropoff,
      };
    });

  const remaining = Math.max(0, bus.capacity - bus.heldCount - bus.bookedCount);
  return {
    _id: String(trip._id),
    routeId: String(trip.routeId._id),
    routeName: trip.routeId.name,
    routeCode: trip.routeId.code,
    origin: trip.routeId.origin,
    destination: trip.routeId.destination,
    busName: bus.name,
    busCount: bus.busCount,
    seatsPerBus: bus.seatsPerBus,
    departureDate: trip.departureDate,
    departureTime: trip.departureTime,
    departureAt: trip.departureAt,
    bookingClosesAt: trip.bookingClosesAt,
    seatSelectionCutoffAt: trip.seatSelectionCutoffAt,
    status: trip.status,
    bookingOpen: trip.status === 'scheduled' && trip.bookingClosesAt > now && remaining > 0,
    farePesewas: trip.farePesewas,
    fareFormatted: formatPesewas(trip.farePesewas),
    capacity: bus.capacity,
    heldCount: trip.heldCount,
    bookedCount: trip.bookedCount,
    remainingPlaces: remaining,
    availableSeats: remaining,
    delayNote: trip.delayNote || '',
    stops,
  };
}

async function getBookingByAccessToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking link is invalid.');
  }
  const accessTokenHash = hmacSha256Hex(rawToken, env.TOKEN_HASH_SECRET);
  const booking = await Booking.findOne({ accessTokenHash })
    .populate('tripId')
    .populate('routeId', 'name code origin destination')
    .populate('pickupStopId', 'name landmark')
    .populate('dropoffStopId', 'name landmark')
    .lean();

  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  // Trigger lazy expiry check if booking has passed its hold window
  if (
    (booking.status === 'pending_payment' || booking.status === 'reserved') &&
    booking.holdExpiresAt <= new Date()
  ) {
    await expireOverdueHolds({ tripId: booking.tripId._id, notify: true });
    const refreshed = await Booking.findById(booking._id)
      .populate('tripId')
      .populate('routeId', 'name code origin destination')
      .populate('pickupStopId', 'name landmark')
      .populate('dropoffStopId', 'name landmark')
      .lean();
    return refreshed;
  }

  return booking;
}

async function getBookingsForVerifiedPhone(phoneE164) {
  await expireOverdueHolds({ notify: true });

  const bookings = await Booking.find({ phoneE164 })
    .populate('tripId', 'departureDate departureTime departureAt status delayNote bookingClosesAt')
    .populate('routeId', 'name code origin destination')
    .populate('pickupStopId', 'name')
    .populate('dropoffStopId', 'name')
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();

  const bookingIds = bookings.map((b) => b._id);
  const tickets = await Ticket.find({ bookingId: { $in: bookingIds } })
    .select('bookingId ticketNumber passengerName seatLabel status checkedInAt')
    .lean();

  const ticketsByBooking = new Map();
  for (const t of tickets) {
    const key = String(t.bookingId);
    if (!ticketsByBooking.has(key)) ticketsByBooking.set(key, []);
    ticketsByBooking.get(key).push(t);
  }

  return bookings.map((b) => ({
    _id: String(b._id),
    bookingRef: b.bookingRef,
    status: b.status,
    bookingType: b.bookingType,
    seatCount: b.seatCount,
    totalAmountPesewas: b.totalAmountPesewas,
    totalFormatted: formatPesewas(b.totalAmountPesewas),
    holdExpiresAt: b.holdExpiresAt,
    paidAt: b.paidAt,
    route: b.routeId ? b.routeId.name : '',
    departureDate: b.tripId ? b.tripId.departureDate : '',
    departureTime: b.tripId ? b.tripId.departureTime : '',
    departureAt: b.tripId ? b.tripId.departureAt : null,
    tripStatus: b.tripId ? b.tripId.status : '',
    pickup: b.pickupStopId ? b.pickupStopId.name : '',
    dropoff: b.dropoffStopId ? b.dropoffStopId.name : '',
    tickets: ticketsByBooking.get(String(b._id)) || [],
  }));
}

module.exports = {
  getGlobalSettings,
  validateRouteStops,
  expireOverdueHolds,
  reconcileTripCounters,
  createHoldOrReservation,
  listAvailableTrips,
  getTripDetails,
  getBookingByAccessToken,
  getBookingsForVerifiedPhone,
};
