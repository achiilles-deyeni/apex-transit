'use strict';

const { Bus, Trip, Booking } = require('../models');

/**
 * Return the single active bus shared by all routes and trips.
 * If none exists yet (e.g. fresh DB without seed), create a default one.
 */
async function getSharedBus({ session = null } = {}) {
  let query = Bus.findOne({ isActive: true }).sort({ createdAt: 1 });
  if (session) query = query.session(session);
  let bus = await query;
  if (!bus) {
    const [created] = await Bus.create(
      [{ name: 'Apex Transit Bus', busCount: 1, seatsPerBus: 45 }],
      session ? { session } : {}
    );
    bus = created;
  }
  return bus;
}

/**
 * Atomically claim `qty` seats on the shared bus and mirror the counter on the trip.
 * Returns null when the bus does not have enough available seats.
 */
async function claimCapacity({ busId, tripId, qty, field = 'heldCount', session }) {
  const bus = await Bus.findOneAndUpdate(
    {
      _id: busId,
      isActive: true,
      $expr: { $lte: [{ $add: ['$heldCount', '$bookedCount', qty] }, '$capacity'] },
    },
    { $inc: { [field]: qty } },
    { new: true, session }
  );
  if (!bus) return null;

  await Trip.updateOne({ _id: tripId }, { $inc: { [field]: qty } }, { session });
  return bus;
}

/**
 * Atomically convert a hold into a paid booking on the shared bus and trip.
 * Returns null when the hold is no longer available.
 */
async function convertHoldToBooked({ busId, tripId, qty, session }) {
  const bus = await Bus.findOneAndUpdate(
    { _id: busId, heldCount: { $gte: qty } },
    { $inc: { heldCount: -qty, bookedCount: qty } },
    { new: true, session }
  );
  if (!bus) return null;

  const trip = await Trip.findOneAndUpdate(
    { _id: tripId, heldCount: { $gte: qty } },
    { $inc: { heldCount: -qty, bookedCount: qty } },
    { new: true, session }
  );
  if (!trip) {
    // Guard against trip-level drift without rolling back the authoritative bus counter
    await Trip.updateOne({ _id: tripId }, { $set: { heldCount: 0 } }, { session });
  }
  return bus;
}

/**
 * Release `qty` held or booked seats on the shared bus and trip (expiry / cancellation).
 */
async function releaseCapacity({ busId, tripId, qty, field = 'heldCount', session }) {
  const bus = await Bus.findOneAndUpdate(
    { _id: busId, [field]: { $gte: qty } },
    { $inc: { [field]: -qty } },
    { new: true, session }
  );
  if (!bus) {
    await Bus.updateOne({ _id: busId }, { $set: { [field]: 0 } }, { session });
  }

  await Trip.findOneAndUpdate(
    { _id: tripId, [field]: { $gte: qty } },
    { $inc: { [field]: -qty } },
    { session }
  );
  return bus;
}

/**
 * Recompute the shared bus's held/booked counters from all active Booking documents.
 */
async function syncSharedBusCounters({ session = null } = {}) {
  let agg = Booking.aggregate([
    {
      $group: {
        _id: '$status',
        totalSeats: { $sum: '$seatCount' },
      },
    },
  ]);
  if (session) agg = agg.session(session);
  const rows = await agg;

  let held = 0;
  let booked = 0;
  for (const row of rows) {
    if (row._id === 'pending_payment' || row._id === 'reserved') held += row.totalSeats;
    if (row._id === 'paid') booked += row.totalSeats;
  }

  const bus = await getSharedBus({ session });
  bus.heldCount = held;
  bus.bookedCount = booked;
  await bus.save(session ? { session } : {});
  return bus;
}

module.exports = {
  getSharedBus,
  claimCapacity,
  convertHoldToBooked,
  releaseCapacity,
  syncSharedBusCounters,
};
