'use strict';

const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const PDFDocument = require('pdfkit');
const { stringify } = require('csv-stringify/sync');
const { env } = require('../config/env');
const {
  Booking,
  Ticket,
  Trip,
  Route,
  Stop,
  Bus,
  Payment,
} = require('../models');
const { AppError } = require('../middleware/errors');
const {
  generateOpaqueToken,
  generatePaymentRef,
  hmacSha256Hex,
  verifyQrPayload,
} = require('../utils/crypto');
const {
  formatAccraDateShort,
  formatAccraDateTime,
  formatAccraTime,
  formatPesewas,
  formatPesewasAscii,
} = require('../utils/time');
const { validateRouteStops } = require('./booking.service');
const {
  getSharedBus,
  claimCapacity,
  convertHoldToBooked,
  releaseCapacity,
} = require('./capacity.service');
const { generateTicketNumber } = require('./payment.service');
const { sendSms } = require('./sms/sms.service');
const { recordAudit } = require('./audit.service');

const FONT_REGULAR = path.join(__dirname, '..', 'assets', 'fonts', 'NotoSans-Regular.ttf');
const FONT_BOLD = path.join(__dirname, '..', 'assets', 'fonts', 'NotoSans-Bold.ttf');

/**
 * Owner-only manual "mark as paid" — requires a recorded reason and creates full audit trail.
 */
async function ownerMarkBookingPaid({ bookingId, reason, admin, req = null }) {
  if (!admin || admin.role !== 'owner') {
    throw new AppError(403, 'OWNER_ONLY', 'Only the Owner can manually mark a booking as paid.');
  }
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 5) {
    throw new AppError(
      400,
      'REASON_REQUIRED',
      'A recorded reason (at least 5 characters) is required to manually mark a booking as paid.'
    );
  }

  const session = await mongoose.startSession();
  let booking = null;
  let trip = null;
  let route = null;
  let seatSelectToken = null;
  let manualRef = null;

  try {
    await session.withTransaction(async () => {
      booking = await Booking.findById(bookingId).session(session);
      if (!booking) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      if (booking.status === 'paid') {
        throw new AppError(409, 'ALREADY_PAID', 'Booking is already paid.');
      }
      if (['cancelled', 'refunded', 'moved'].includes(booking.status)) {
        throw new AppError(400, 'BOOKING_NOT_PAYABLE', `Cannot mark a ${booking.status} booking as paid.`);
      }

      const qty = booking.seatCount;
      const beforeStatus = booking.status;
      let secured = false;
      const bus = await getSharedBus({ session });

      if (booking.status === 'pending_payment' || booking.status === 'reserved') {
        const convertedBus = await convertHoldToBooked({
          busId: bus._id,
          tripId: booking.tripId,
          qty,
          session,
        });
        if (convertedBus) secured = true;
      }

      if (!secured) {
        const claimedBus = await claimCapacity({
          busId: bus._id,
          tripId: booking.tripId,
          qty,
          field: 'bookedCount',
          session,
        });
        if (!claimedBus) {
          throw new AppError(409, 'TRIP_FULL', 'Not enough free capacity on the bus to mark booking as paid.');
        }
      }
      trip = await Trip.findById(booking.tripId).session(session);

      route = await Route.findById(booking.routeId).session(session);
      manualRef = `MANUAL-${generatePaymentRef()}`;

      await Payment.create(
        [
          {
            reference: manualRef,
            bookingId: booking._id,
            tripId: booking.tripId,
            provider: 'manual_owner',
            expectedAmountPesewas: booking.totalAmountPesewas,
            paidAmountPesewas: booking.totalAmountPesewas,
            currency: 'GHS',
            paidCurrency: 'GHS',
            channel: 'manual_owner',
            status: 'manual_paid',
            paidAt: new Date(),
            manualReason: cleanReason,
            approvedByAdminId: admin._id,
          },
        ],
        { session }
      );

      seatSelectToken = generateOpaqueToken(32);
      booking.status = 'paid';
      booking.paidAt = new Date();
      booking.seatSelectTokenHash = hmacSha256Hex(seatSelectToken, env.TOKEN_HASH_SECRET);
      await booking.save({ session });

      for (let i = 0; i < qty; i += 1) {
        const ticketNumber = await generateTicketNumber(trip.departureAt, session);
        const rawView = generateOpaqueToken(32);
        await Ticket.create(
          [
            {
              ticketNumber,
              bookingId: booking._id,
              tripId: trip._id,
              routeId: booking.routeId,
              pickupStopId: booking.pickupStopId,
              dropoffStopId: booking.dropoffStopId,
              passengerName: booking.contactName,
              phoneE164: booking.phoneE164,
              seatLabel: null,
              amountPesewas: booking.unitFarePesewas,
              status: 'active',
              viewTokenHash: hmacSha256Hex(rawView, env.TOKEN_HASH_SECRET),
            },
          ],
          { session }
        );
      }

      await recordAudit({
        actor: admin,
        action: 'booking.mark_paid_manual',
        entityType: 'Booking',
        entityId: booking._id,
        reason: cleanReason,
        before: { status: beforeStatus },
        after: { status: 'paid', paymentReference: manualRef, seatCount: qty },
        req,
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  const seatLink = `${env.APP_BASE_URL}/seats/${seatSelectToken}`;
  await sendSms({
    idempotencyKey: `booking:${booking._id}:payment_confirmed`,
    type: 'payment_confirmed',
    bookingId: booking._id,
    tripId: booking.tripId,
    to: booking.phoneE164,
    message: `Apex Transit: Payment confirmed for booking ${booking.bookingRef} (${route ? route.name : 'your trip'}). Select your ${booking.seatCount} seat(s): ${seatLink}`,
  });

  return { booking, paymentReference: manualRef, seatSelectToken };
}

/**
 * Cancel a booking/reservation atomically, freeing trip capacity and active seats.
 */
async function cancelBookingByAdmin({ bookingId, reason, admin, req = null }) {
  const cleanReason = String(reason || '').trim() || 'Cancelled by admin';
  const session = await mongoose.startSession();
  let booking = null;
  let beforeStatus = null;

  try {
    await session.withTransaction(async () => {
      booking = await Booking.findById(bookingId).session(session);
      if (!booking) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      if (['cancelled', 'expired', 'refunded', 'moved'].includes(booking.status)) {
        throw new AppError(400, 'ALREADY_CLOSED', `Booking is already ${booking.status}.`);
      }

      beforeStatus = booking.status;
      const qty = booking.seatCount;

      const bus = await getSharedBus({ session });
      if (beforeStatus === 'pending_payment' || beforeStatus === 'reserved') {
        await releaseCapacity({
          busId: bus._id,
          tripId: booking.tripId,
          qty,
          field: 'heldCount',
          session,
        });
      } else if (beforeStatus === 'paid') {
        await releaseCapacity({
          busId: bus._id,
          tripId: booking.tripId,
          qty,
          field: 'bookedCount',
          session,
        });
        await Ticket.updateMany(
          { bookingId: booking._id, status: 'active' },
          { $set: { status: 'cancelled' } },
          { session }
        );
      }

      booking.status = 'cancelled';
      booking.cancelledAt = new Date();
      booking.cancelReason = cleanReason;
      await booking.save({ session });

      await recordAudit({
        actor: admin,
        action: 'booking.cancel',
        entityType: 'Booking',
        entityId: booking._id,
        reason: cleanReason,
        before: { status: beforeStatus },
        after: { status: 'cancelled' },
        req,
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  return booking;
}

/**
 * Move a booking cleanly from one trip to another inside a transaction.
 * Releases capacity & seats on old trip, claims capacity on target trip, and clears seat labels so passenger picks on new bus.
 */
async function moveBookingToTrip({
  bookingId,
  targetTripId,
  pickupStopId,
  dropoffStopId,
  reason,
  admin,
  req = null,
}) {
  const cleanReason = String(reason || '').trim() || 'Moved by admin';
  const session = await mongoose.startSession();
  let booking = null;
  let targetTrip = null;
  let targetRoute = null;
  let seatSelectToken = null;
  let oldTripId = null;

  try {
    await session.withTransaction(async () => {
      booking = await Booking.findById(bookingId).session(session);
      if (!booking) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      if (!['paid', 'reserved', 'pending_payment'].includes(booking.status)) {
        throw new AppError(400, 'NOT_MOVABLE', `Cannot move a ${booking.status} booking.`);
      }
      if (String(booking.tripId) === String(targetTripId)) {
        throw new AppError(400, 'SAME_TRIP', 'Target trip must be different from the current trip.');
      }

      oldTripId = booking.tripId;
      targetTrip = await Trip.findById(targetTripId).session(session);
      if (!targetTrip || targetTrip.status !== 'scheduled') {
        throw new AppError(404, 'TARGET_TRIP_UNAVAILABLE', 'Target trip is not available.');
      }

      targetRoute = await Route.findById(targetTrip.routeId).session(session);
      const nextPickup = pickupStopId || booking.pickupStopId;
      const nextDropoff = dropoffStopId || booking.dropoffStopId;
      validateRouteStops(targetRoute, nextPickup, nextDropoff);

      const qty = booking.seatCount;
      const isPaid = booking.status === 'paid';
      const incField = isPaid ? 'bookedCount' : 'heldCount';
      const bus = await getSharedBus({ session });
      const oldTrip = await Trip.findById(oldTripId).session(session);
      const sameBus = oldTrip && String(oldTrip.busId) === String(targetTrip.busId);

      if (sameBus) {
        // Same shared bus: the seat is already held/booked on the bus. Only move the trip counters.
        const updatedTarget = await Trip.findOneAndUpdate(
          {
            _id: targetTrip._id,
            status: 'scheduled',
            $expr: { $lte: [{ $add: ['$heldCount', '$bookedCount', qty] }, '$capacity'] },
          },
          { $inc: { [incField]: qty } },
          { new: true, session }
        );
        if (!updatedTarget) {
          throw new AppError(409, 'TARGET_TRIP_FULL', 'Target trip does not have enough free places.');
        }
        await Trip.findOneAndUpdate(
          { _id: oldTripId, [incField]: { $gte: qty } },
          { $inc: { [incField]: -qty } },
          { session }
        );
      } else {
        // Different bus (future-proof): claim on target bus then release on old bus.
        const claimedBus = await claimCapacity({
          busId: targetTrip.busId,
          tripId: targetTrip._id,
          qty,
          field: incField,
          session,
        });
        if (!claimedBus) {
          throw new AppError(409, 'TARGET_TRIP_FULL', 'Target trip does not have enough free places.');
        }
        await releaseCapacity({
          busId: oldTrip.busId,
          tripId: oldTripId,
          qty,
          field: incField,
          session,
        });
      }

      booking.tripId = targetTrip._id;
      booking.routeId = targetRoute._id;
      booking.pickupStopId = nextPickup;
      booking.dropoffStopId = nextDropoff;
      booking.movedToTripId = targetTrip._id;

      if (isPaid) {
        seatSelectToken = generateOpaqueToken(32);
        booking.seatSelectTokenHash = hmacSha256Hex(seatSelectToken, env.TOKEN_HASH_SECRET);
        await Ticket.updateMany(
          { bookingId: booking._id, status: 'active' },
          {
            $set: {
              tripId: targetTrip._id,
              routeId: targetRoute._id,
              pickupStopId: nextPickup,
              dropoffStopId: nextDropoff,
              seatLabel: null,
              seatAssignedBy: null,
              seatAssignedAt: null,
            },
            $inc: { qrTokenVersion: 1 },
          },
          { session }
        );
      }

      await booking.save({ session });

      await recordAudit({
        actor: admin,
        action: 'booking.move',
        entityType: 'Booking',
        entityId: booking._id,
        reason: cleanReason,
        before: { tripId: String(oldTripId) },
        after: { tripId: String(targetTrip._id), routeId: String(targetRoute._id) },
        req,
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  if (booking.status === 'paid' && seatSelectToken) {
    const depLabel = formatAccraDateTime(targetTrip.departureAt);
    await sendSms({
      idempotencyKey: `booking:${booking._id}:moved:${targetTrip._id}:${Date.now()}`,
      type: 'schedule_change_or_cancellation',
      bookingId: booking._id,
      tripId: targetTrip._id,
      to: booking.phoneE164,
      message: `Apex Transit: Your booking ${booking.bookingRef} has been moved to ${targetRoute.name} departing ${depLabel}. Please pick your new seat(s): ${env.APP_BASE_URL}/seats/${seatSelectToken}`,
    });
  }

  return { booking, targetTrip, seatSelectToken };
}

/**
 * Verify a QR code token OR manual ticket number and atomically mark it checked in.
 * Rejects invalid/forged tokens, wrong trip, cancelled/refunded tickets, and already-used tickets.
 */
async function verifyAndCheckInTicket({ qrToken = '', ticketNumber = '', tripId = null, admin, req = null }) {
  let ticketFilter = null;
  let expectedVersion = null;

  if (qrToken && qrToken.trim()) {
    const decoded = verifyQrPayload(qrToken.trim(), env.QR_SIGNING_SECRET);
    if (!decoded) {
      throw new AppError(400, 'INVALID_QR', 'Invalid or tampered ticket QR code.');
    }
    ticketFilter = {
      _id: decoded.ticketId,
      ticketNumber: decoded.ticketNumber,
    };
    expectedVersion = decoded.version;
  } else if (ticketNumber && ticketNumber.trim()) {
    ticketFilter = { ticketNumber: ticketNumber.trim().toUpperCase() };
  } else {
    throw new AppError(400, 'MISSING_TICKET', 'Scan a QR code or enter a ticket number.');
  }

  const ticket = await Ticket.findOne(ticketFilter);
  if (!ticket) {
    throw new AppError(404, 'TICKET_NOT_FOUND', 'Ticket was not found in the system.');
  }

  if (expectedVersion !== null && ticket.qrTokenVersion !== expectedVersion) {
    throw new AppError(
      400,
      'QR_SUPERSEDED',
      'This QR code is outdated (ticket was updated or moved). Ask passenger for the latest ticket.'
    );
  }

  if (tripId && String(ticket.tripId) !== String(tripId)) {
    throw new AppError(400, 'WRONG_TRIP', `Ticket ${ticket.ticketNumber} belongs to a different trip.`);
  }

  if (ticket.status !== 'active') {
    throw new AppError(
      400,
      'TICKET_INACTIVE',
      `Ticket ${ticket.ticketNumber} is ${ticket.status.toUpperCase()} and cannot board.`
    );
  }

  const booking = await Booking.findById(ticket.bookingId).lean();
  if (!booking || booking.status !== 'paid') {
    throw new AppError(400, 'BOOKING_UNPAID', 'Booking payment is not confirmed.');
  }

  // Atomic check-in guard prevents double boarding on concurrent scans
  const now = new Date();
  const checked = await Ticket.findOneAndUpdate(
    { _id: ticket._id, status: 'active', checkedInAt: null },
    { $set: { checkedInAt: now, checkedInBy: admin._id } },
    { new: true }
  );

  if (!checked) {
    const existing = await Ticket.findById(ticket._id).lean();
    const when = existing && existing.checkedInAt ? formatAccraDateTime(existing.checkedInAt) : 'earlier';
    throw new AppError(
      409,
      'ALREADY_CHECKED_IN',
      `ALREADY USED! Ticket ${ticket.ticketNumber} was already checked in at ${when}.`
    );
  }

  const [pickup, dropoff, route, trip] = await Promise.all([
    Stop.findById(checked.pickupStopId).lean(),
    Stop.findById(checked.dropoffStopId).lean(),
    Route.findById(checked.routeId).lean(),
    Trip.findById(checked.tripId).lean(),
  ]);

  await recordAudit({
    actor: admin,
    action: 'ticket.checkin',
    entityType: 'Ticket',
    entityId: checked._id,
    after: { ticketNumber: checked.ticketNumber, seatLabel: checked.seatLabel, checkedInAt: now },
    req,
  });

  return {
    ticketNumber: checked.ticketNumber,
    passengerName: checked.passengerName,
    seatLabel: checked.seatLabel || 'UNASSIGNED',
    pickup: pickup ? pickup.name : '',
    dropoff: dropoff ? dropoff.name : '',
    routeName: route ? route.name : '',
    departureDate: trip ? trip.departureDate : '',
    departureTime: trip ? trip.departureTime : '',
    checkedInAt: now,
    checkedInAtFormatted: formatAccraDateTime(now),
  };
}

/**
 * Build passenger manifest grouped strictly by pickup stop order on the route.
 */
async function buildTripManifest(tripId) {
  const trip = await Trip.findById(tripId)
    .populate('routeId')
    .populate('busId', 'name plateNumber capacity')
    .lean();
  if (!trip) throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');

  const stops = await Stop.find().lean();
  const stopMap = new Map(stops.map((s) => [String(s._id), s]));

  const orderMap = new Map();
  for (const rs of (trip.routeId && trip.routeId.stops) || []) {
    orderMap.set(String(rs.stopId), rs.order);
  }

  const tickets = await Ticket.find({ tripId: trip._id, status: 'active' })
    .sort({ seatLabel: 1, ticketNumber: 1 })
    .lean();

  const bookings = await Booking.find({
    _id: { $in: tickets.map((t) => t.bookingId) },
  })
    .select('emergencyContact')
    .lean();
  const emergencyByBooking = new Map(
    bookings.map((b) => [String(b._id), b.emergencyContact || null])
  );

  const groupsMap = new Map();
  for (const t of tickets) {
    const pId = String(t.pickupStopId);
    const pStop = stopMap.get(pId);
    const dStop = stopMap.get(String(t.dropoffStopId));
    if (!groupsMap.has(pId)) {
      groupsMap.set(pId, {
        pickupStopId: pId,
        pickupName: pStop ? pStop.name : 'Unknown',
        order: orderMap.has(pId) ? orderMap.get(pId) : 999,
        passengers: [],
      });
    }
    groupsMap.get(pId).passengers.push({
      ticketNumber: t.ticketNumber,
      passengerName: t.passengerName,
      phoneE164: t.phoneE164,
      seatLabel: t.seatLabel || 'Unassigned',
      dropoffName: dStop ? dStop.name : 'Unknown',
      amountFormatted: formatPesewas(t.amountPesewas),
      amountAscii: formatPesewasAscii(t.amountPesewas),
      checkedInAt: t.checkedInAt,
      emergencyContact: emergencyByBooking.get(String(t.bookingId)) || null,
    });
  }

  const groups = Array.from(groupsMap.values()).sort((a, b) => a.order - b.order);

  return {
    trip: {
      _id: String(trip._id),
      routeName: trip.routeId ? trip.routeId.name : '',
      busName: trip.busId ? trip.busId.name : '',
      plateNumber: trip.busId ? trip.busId.plateNumber : '',
      departureDate: trip.departureDate,
      departureTime: trip.departureTime,
      departureFormatted: `${formatAccraDateShort(trip.departureAt)}, ${formatAccraTime(trip.departureAt)} GMT`,
      capacity: trip.capacity,
      bookedCount: trip.bookedCount,
      heldCount: trip.heldCount,
    },
    totalPassengers: tickets.length,
    checkedInCount: tickets.filter((t) => Boolean(t.checkedInAt)).length,
    groups,
  };
}

function generateManifestCsv(manifest) {
  const rows = [];
  for (const g of manifest.groups) {
    for (const p of g.passengers) {
      rows.push({
        Pickup: g.pickupName,
        Seat: p.seatLabel,
        'Ticket No': p.ticketNumber,
        Passenger: p.passengerName,
        Phone: p.phoneE164,
        'Drop-off': p.dropoffName,
        Fare: p.amountAscii,
        'Checked In': p.checkedInAt ? formatAccraDateTime(p.checkedInAt) : 'No',
        'Emergency Contact': p.emergencyContact ? p.emergencyContact.name : '',
        'Emergency Phone': p.emergencyContact ? p.emergencyContact.phone : '',
        'Emergency Relationship': p.emergencyContact ? p.emergencyContact.relationship : '',
      });
    }
  }
  return stringify(rows, { header: true });
}

async function generateManifestPdfBuffer(manifest) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const useNoto = fs.existsSync(FONT_REGULAR) && fs.existsSync(FONT_BOLD);
    if (useNoto) {
      doc.registerFont('ApexRegular', FONT_REGULAR);
      doc.registerFont('ApexBold', FONT_BOLD);
    }
    const fReg = useNoto ? 'ApexRegular' : 'Helvetica';
    const fBold = useNoto ? 'ApexBold' : 'Helvetica-Bold';

    doc.rect(36, 36, 523, 54).fill('#060B5B');
    doc.fillColor('#FFD400').font(fBold).fontSize(16).text('APEX TRANSIT — PASSENGER MANIFEST', 50, 48);
    doc
      .fillColor('#FFFFFF')
      .font(fReg)
      .fontSize(9.5)
      .text(
        `${manifest.trip.routeName}  |  ${manifest.trip.departureFormatted}  |  ${manifest.trip.busName} (${manifest.trip.plateNumber || 'N/A'})`,
        50,
        70
      );

    let y = 104;
    doc
      .fillColor('#101828')
      .font(fBold)
      .fontSize(10)
      .text(`Total Passengers: ${manifest.totalPassengers} / ${manifest.trip.capacity}   |   Checked In: ${manifest.checkedInCount}`, 36, y);
    y += 22;

    if (manifest.groups.length === 0) {
      doc.font(fReg).fontSize(10).text('No active passengers yet.', 36, y);
    }

    for (const g of manifest.groups) {
      if (y > 740) { doc.addPage(); y = 40; }
      doc.rect(36, y, 523, 22).fill('#FFD400');
      doc.fillColor('#04083F').font(fBold).fontSize(10).text(`PICKUP: ${g.pickupName.toUpperCase()} (${g.passengers.length})`, 44, y + 6);
      y += 28;

      for (const p of g.passengers) {
        if (y > 770) { doc.addPage(); y = 40; }
        const status = p.checkedInAt ? 'BOARDED' : '[ ]';
        doc
          .fillColor('#101828')
          .font(fBold)
          .fontSize(9)
          .text(`${p.seatLabel}`, 40, y, { width: 42 })
          .font(fReg)
          .text(`${p.ticketNumber}`, 84, y, { width: 112 })
          .text(p.passengerName, 200, y, { width: 135 })
          .text(p.phoneE164, 338, y, { width: 92 })
          .text(p.dropoffName, 432, y, { width: 80 })
          .font(fBold)
          .text(status, 514, y, { width: 45, align: 'right' });
        y += 15;
        if (p.emergencyContact && p.emergencyContact.name) {
          doc
            .font(fReg)
            .fontSize(8)
            .fillColor('#5B6478')
            .text(
              `Emergency: ${p.emergencyContact.name} — ${p.emergencyContact.phone}${p.emergencyContact.relationship ? ` (${p.emergencyContact.relationship})` : ''}`,
              40,
              y,
              { width: 515 }
            );
          y += 12;
        }
        y += 2;
        doc.moveTo(36, y - 3).lineTo(559, y - 3).lineWidth(0.5).strokeColor('#DCE2EE').stroke();
      }
      y += 10;
    }

    doc.end();
  });
}

async function getAdminDashboardSummary() {
  const now = new Date();
  const [
    upcomingTrips,
    paidBookingsAgg,
    reservedCount,
    attentionPayments,
    failedSmsCount,
  ] = await Promise.all([
    Trip.countDocuments({ status: 'scheduled', departureAt: { $gt: now } }),
    Booking.aggregate([
      { $match: { status: 'paid' } },
      { $group: { _id: null, count: { $sum: 1 }, seats: { $sum: '$seatCount' }, revenuePesewas: { $sum: '$totalAmountPesewas' } } },
    ]),
    Booking.countDocuments({ status: 'reserved', holdExpiresAt: { $gt: now } }),
    Payment.countDocuments({ needsAttention: true, attentionResolvedAt: null }),
    require('../models').SmsLog.countDocuments({ status: 'failed' }),
  ]);

  const paid = paidBookingsAgg[0] || { count: 0, seats: 0, revenuePesewas: 0 };
  return {
    upcomingTrips,
    paidBookings: paid.count,
    paidSeats: paid.seats,
    totalRevenuePesewas: paid.revenuePesewas,
    totalRevenueFormatted: formatPesewas(paid.revenuePesewas),
    activeReservations: reservedCount,
    attentionPayments,
    failedSmsCount,
  };
}

async function getReportsSummary({ from = null, to = null } = {}) {
  const tripFilter = {};
  if (from || to) {
    tripFilter.departureDate = {};
    if (from) tripFilter.departureDate.$gte = from;
    if (to) tripFilter.departureDate.$lte = to;
  }

  const trips = await Trip.find(tripFilter).populate('routeId', 'name').sort({ departureAt: -1 }).lean();
  const tripIds = trips.map((t) => t._id);

  const revenueAgg = await Payment.aggregate([
    {
      $match: {
        tripId: { $in: tripIds },
        status: { $in: ['succeeded', 'manual_paid'] },
      },
    },
    {
      $group: {
        _id: '$tripId',
        revenuePesewas: { $sum: '$paidAmountPesewas' },
        transactions: { $sum: 1 },
      },
    },
  ]);

  const revMap = new Map(revenueAgg.map((r) => [String(r._id), r]));
  let totalRevenuePesewas = 0;
  let totalCapacity = 0;
  let totalBooked = 0;

  const byTrip = trips.map((t) => {
    const rev = revMap.get(String(t._id)) || { revenuePesewas: 0, transactions: 0 };
    totalRevenuePesewas += rev.revenuePesewas || 0;
    totalCapacity += t.capacity;
    totalBooked += t.bookedCount;
    const occupancyPct = t.capacity > 0 ? Math.round((t.bookedCount / t.capacity) * 100) : 0;
    return {
      tripId: String(t._id),
      routeName: t.routeId ? t.routeId.name : '',
      departureDate: t.departureDate,
      departureTime: t.departureTime,
      status: t.status,
      capacity: t.capacity,
      bookedCount: t.bookedCount,
      heldCount: t.heldCount,
      occupancyPct,
      revenuePesewas: rev.revenuePesewas || 0,
      revenueFormatted: formatPesewas(rev.revenuePesewas || 0),
      transactions: rev.transactions,
    };
  });

  return {
    totalRevenuePesewas,
    totalRevenueFormatted: formatPesewas(totalRevenuePesewas),
    totalCapacity,
    totalBooked,
    overallOccupancyPct: totalCapacity > 0 ? Math.round((totalBooked / totalCapacity) * 100) : 0,
    byTrip,
  };
}

module.exports = {
  ownerMarkBookingPaid,
  cancelBookingByAdmin,
  moveBookingToTrip,
  verifyAndCheckInTicket,
  buildTripManifest,
  generateManifestCsv,
  generateManifestPdfBuffer,
  getAdminDashboardSummary,
  getReportsSummary,
};
