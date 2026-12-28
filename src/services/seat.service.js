'use strict';

const mongoose = require('mongoose');
const { env } = require('../config/env');
const { Booking, Trip, Bus, Ticket, Route, Stop } = require('../models');
const { AppError } = require('../middleware/errors');
const { generateOpaqueToken, hmacSha256Hex } = require('../utils/crypto');
const { formatAccraDateShort, formatAccraTime, formatPesewas } = require('../utils/time');
const { sendSms } = require('./sms/sms.service');

async function findBookingBySeatOrAccessToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    throw new AppError(404, 'INVALID_LINK', 'Seat selection link is invalid.');
  }
  const tokenHash = hmacSha256Hex(rawToken.trim(), env.TOKEN_HASH_SECRET);
  const booking = await Booking.findOne({
    $or: [{ seatSelectTokenHash: tokenHash }, { accessTokenHash: tokenHash }],
  });
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking link not found.');
  }
  if (booking.status !== 'paid') {
    throw new AppError(
      403,
      'PAYMENT_REQUIRED',
      'Seat selection opens only after your payment has been confirmed.'
    );
  }
  return booking;
}

async function getSeatMapForToken(rawToken) {
  const booking = await findBookingBySeatOrAccessToken(rawToken);
  const [trip, bus, route, pickup, dropoff, tickets, occupiedTickets] = await Promise.all([
    Trip.findById(booking.tripId).lean(),
    Trip.findById(booking.tripId).then((t) => (t ? Bus.findById(t.busId).lean() : null)),
    Route.findById(booking.routeId).lean(),
    Stop.findById(booking.pickupStopId).lean(),
    Stop.findById(booking.dropoffStopId).lean(),
    Ticket.find({ bookingId: booking._id, status: 'active' }).sort({ ticketNumber: 1 }).lean(),
    Ticket.find({
      tripId: booking.tripId,
      status: 'active',
      seatLabel: { $type: 'string' },
    })
      .select('seatLabel bookingId')
      .lean(),
  ]);

  if (!trip || !bus) {
    throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip or bus layout not found.');
  }

  const takenByOthers = new Set();
  const mineLabels = new Set();
  for (const ot of occupiedTickets) {
    if (String(ot.bookingId) === String(booking._id)) {
      mineLabels.add(ot.seatLabel);
    } else {
      takenByOthers.add(ot.seatLabel);
    }
  }

  const grid = bus.seats.map((cell) => {
    const isMine = cell.type === 'seat' && mineLabels.has(cell.label);
    const isTaken = cell.type === 'seat' && takenByOthers.has(cell.label);
    return {
      row: cell.row,
      col: cell.col,
      type: cell.type,
      label: cell.label,
      state:
        cell.type !== 'seat'
          ? cell.type
          : isMine
            ? 'mine'
            : isTaken
              ? 'taken'
              : 'available',
    };
  });

  const allAssigned = tickets.length > 0 && tickets.every((t) => Boolean(t.seatLabel));
  const pastCutoff = trip.seatSelectionCutoffAt && new Date(trip.seatSelectionCutoffAt) <= new Date();

  return {
    booking: {
      bookingRef: booking.bookingRef,
      contactName: booking.contactName,
      seatCount: booking.seatCount,
      totalFormatted: formatPesewas(booking.totalAmountPesewas),
      allAssigned,
    },
    trip: {
      _id: String(trip._id),
      routeName: route ? route.name : '',
      departureDate: trip.departureDate,
      departureTime: trip.departureTime,
      departureAt: trip.departureAt,
      seatSelectionCutoffAt: trip.seatSelectionCutoffAt,
      pastCutoff,
      busName: bus.name,
      pickup: pickup ? pickup.name : '',
      dropoff: dropoff ? dropoff.name : '',
    },
    layout: {
      rows: bus.layoutRows,
      cols: bus.layoutCols,
      cells: grid,
    },
    tickets: tickets.map((t) => ({
      _id: String(t._id),
      ticketNumber: t.ticketNumber,
      passengerName: t.passengerName,
      seatLabel: t.seatLabel,
      seatAssignedBy: t.seatAssignedBy,
      status: t.status,
    })),
  };
}

/**
 * Atomically assign one or more seats for a paid booking.
 * If any chosen seat is taken concurrently, the entire transaction rolls back
 * and returns 409 SEAT_TAKEN so the passenger can choose again.
 */
async function assignSeatsByToken({ rawToken, selections, now = new Date(), notify = true }) {
  const booking = await findBookingBySeatOrAccessToken(rawToken);
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new AppError(400, 'EMPTY_SELECTIONS', 'Please choose at least one seat.');
  }

  const trip = await Trip.findById(booking.tripId).lean();
  if (!trip) {
    throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
  }
  const bus = await Bus.findById(trip.busId).lean();
  if (!bus) {
    throw new AppError(404, 'BUS_NOT_FOUND', 'Bus layout not found.');
  }

  const validSeatSet = new Set(
    bus.seats.filter((c) => c.type === 'seat').map((c) => c.label.toUpperCase())
  );

  // Normalize & validate unique seat labels within this request
  const chosenLabels = new Set();
  const normalized = selections.map((sel) => {
    const label = String(sel.seatLabel || '').trim().toUpperCase();
    if (!validSeatSet.has(label)) {
      throw new AppError(400, 'INVALID_SEAT', `Seat ${label || '(blank)'} does not exist on this bus.`);
    }
    if (chosenLabels.has(label)) {
      throw new AppError(400, 'DUPLICATE_SEAT_IN_REQUEST', `You selected seat ${label} more than once.`);
    }
    chosenLabels.add(label);
    return {
      ticketId: String(sel.ticketId),
      seatLabel: label,
      passengerName:
        typeof sel.passengerName === 'string' && sel.passengerName.trim().length >= 2
          ? sel.passengerName.trim().slice(0, 100)
          : null,
    };
  });

  const session = await mongoose.startSession();
  const updatedTickets = [];
  const rawViewTokens = new Map();

  try {
    await session.withTransaction(async () => {
      const bookingTickets = await Ticket.find({
        bookingId: booking._id,
        status: 'active',
      }).session(session);

      if (bookingTickets.length === 0) {
        throw new AppError(404, 'TICKETS_NOT_FOUND', 'No active tickets found for this booking.');
      }

      // Disallow re-picking if ALL tickets already have seats assigned by passenger/auto/admin
      if (bookingTickets.every((t) => Boolean(t.seatLabel))) {
        throw new AppError(
          409,
          'SEATS_ALREADY_ASSIGNED',
          'Seats have already been selected for this booking. Contact support to request a change.'
        );
      }

      const byId = new Map(bookingTickets.map((t) => [String(t._id), t]));
      for (const sel of normalized) {
        const ticket = byId.get(sel.ticketId);
        if (!ticket) {
          throw new AppError(400, 'INVALID_TICKET', 'Ticket does not belong to this booking.');
        }
        if (ticket.seatLabel) {
          throw new AppError(
            409,
            'SEAT_ALREADY_ASSIGNED',
            `Ticket ${ticket.ticketNumber} already has seat ${ticket.seatLabel}.`
          );
        }

        const rawView = generateOpaqueToken(32);
        const viewTokenHash = hmacSha256Hex(rawView, env.TOKEN_HASH_SECRET);
        ticket.seatLabel = sel.seatLabel;
        ticket.seatAssignedBy = 'passenger';
        ticket.seatAssignedAt = now;
        ticket.viewTokenHash = viewTokenHash;
        if (sel.passengerName) {
          ticket.passengerName = sel.passengerName;
        }
        await ticket.save({ session });
        updatedTickets.push(ticket);
        rawViewTokens.set(String(ticket._id), rawView);
      }
    });
  } catch (err) {
    if (err && err.code === 11000 && String(err.message).includes('uniq_active_seat_per_trip')) {
      throw new AppError(
        409,
        'SEAT_TAKEN',
        'One of the seats you picked was just taken by another passenger. Please choose another seat.'
      );
    }
    throw err;
  } finally {
    await session.endSession();
  }

  if (notify && updatedTickets.length > 0) {
    await sendTicketIssuedSms({ booking, trip, tickets: updatedTickets, rawViewTokens });
  }

  return {
    bookingRef: booking.bookingRef,
    tickets: updatedTickets.map((t) => ({
      _id: String(t._id),
      ticketNumber: t.ticketNumber,
      passengerName: t.passengerName,
      seatLabel: t.seatLabel,
      viewToken: rawViewTokens.get(String(t._id)),
      viewUrl: `/tickets/${rawViewTokens.get(String(t._id))}`,
      pdfUrl: `/tickets/${rawViewTokens.get(String(t._id))}/pdf`,
    })),
  };
}

async function sendTicketIssuedSms({ booking, trip, tickets, rawViewTokens, prefix = '' }) {
  const [route, pickup, dropoff] = await Promise.all([
    Route.findById(booking.routeId).lean(),
    Stop.findById(booking.pickupStopId).lean(),
    Stop.findById(booking.dropoffStopId).lean(),
  ]);

  const routeName = route ? route.name : 'your trip';
  const dateLabel = formatAccraDateShort(trip.departureAt);
  const timeLabel = formatAccraTime(trip.departureAt);
  const pickupName = pickup ? pickup.name : '';
  const dropoffName = dropoff ? dropoff.name : '';

  const listSummary = tickets
    .map((t) => `${t.ticketNumber} (Seat ${t.seatLabel})`)
    .join(', ');
  const firstToken = rawViewTokens.get(String(tickets[0]._id));
  const link = firstToken ? `${env.APP_BASE_URL}/tickets/${firstToken}` : env.APP_BASE_URL;

  const msg = `Apex Transit: ${prefix}Ticket ready! ${listSummary}. ${routeName}, ${dateLabel} ${timeLabel}. ${pickupName} -> ${dropoffName}. View/PDF: ${link}`;

  const keySuffix = tickets.map((t) => t.ticketNumber).sort().join('_');
  await sendSms({
    idempotencyKey: `booking:${booking._id}:ticket_issued:${keySuffix}`,
    type: 'ticket_issued',
    bookingId: booking._id,
    tripId: trip._id,
    to: booking.phoneE164,
    message: msg,
  });
}

/**
 * Automatically assign free seats to paid passengers who have not picked a seat
 * once the trip's `seatSelectionCutoffAt` has passed.
 */
async function autoAssignSeatsPastCutoff({ now = new Date(), notify = true } = {}) {
  const trips = await Trip.find({
    status: 'scheduled',
    seatSelectionCutoffAt: { $lte: now },
    departureAt: { $gt: now },
  }).lean();

  let assignedCount = 0;

  for (const trip of trips) {
    const unassigned = await Ticket.find({
      tripId: trip._id,
      status: 'active',
      seatLabel: null,
    }).sort({ createdAt: 1 });

    if (unassigned.length === 0) continue;

    const bus = await Bus.findById(trip.busId).lean();
    if (!bus) continue;

    const orderedSeatLabels = bus.seats
      .filter((c) => c.type === 'seat')
      .sort((a, b) => (a.row - b.row) || (a.col - b.col))
      .map((c) => c.label.toUpperCase());

    const takenDocs = await Ticket.find({
      tripId: trip._id,
      status: 'active',
      seatLabel: { $type: 'string' },
    })
      .select('seatLabel')
      .lean();
    const taken = new Set(takenDocs.map((d) => d.seatLabel));

    const assignedByBooking = new Map();

    for (const ticket of unassigned) {
      let placed = false;
      for (const candidate of orderedSeatLabels) {
        if (taken.has(candidate)) continue;
        const rawView = generateOpaqueToken(32);
        const viewTokenHash = hmacSha256Hex(rawView, env.TOKEN_HASH_SECRET);
        try {
          const updated = await Ticket.findOneAndUpdate(
            { _id: ticket._id, status: 'active', seatLabel: null },
            {
              $set: {
                seatLabel: candidate,
                seatAssignedBy: 'auto',
                seatAssignedAt: now,
                viewTokenHash,
              },
            },
            { new: true }
          );
          if (updated) {
            taken.add(candidate);
            assignedCount += 1;
            placed = true;
            const bKey = String(updated.bookingId);
            if (!assignedByBooking.has(bKey)) {
              assignedByBooking.set(bKey, { tickets: [], rawViewTokens: new Map() });
            }
            const bucket = assignedByBooking.get(bKey);
            bucket.tickets.push(updated);
            bucket.rawViewTokens.set(String(updated._id), rawView);
          }
          break;
        } catch (err) {
          if (err && err.code === 11000) {
            taken.add(candidate);
            continue;
          }
          throw err;
        }
      }
      if (!placed) break;
    }

    if (notify) {
      for (const [bookingId, bucket] of assignedByBooking.entries()) {
        const booking = await Booking.findById(bookingId).lean();
        if (booking) {
          await sendTicketIssuedSms({
            booking,
            trip,
            tickets: bucket.tickets,
            rawViewTokens: bucket.rawViewTokens,
            prefix: 'Seat auto-assigned — ',
          });
        }
      }
    }

    const stillUnassigned = await Ticket.countDocuments({
      tripId: trip._id,
      status: 'active',
      seatLabel: null,
    });
    if (stillUnassigned === 0) {
      await Trip.updateOne({ _id: trip._id }, { $set: { autoSeatsAssignedAt: now } });
    }
  }

  return { assignedCount };
}

module.exports = {
  findBookingBySeatOrAccessToken,
  getSeatMapForToken,
  assignSeatsByToken,
  autoAssignSeatsPastCutoff,
};
