'use strict';

const express = require('express');
const bcrypt = require('bcrypt');
const { z } = require('zod');
const {
  Stop,
  Location,
  Route,
  Bus,
  Trip,
  Booking,
  Ticket,
  Payment,
  SmsLog,
  AuditLog,
  Setting,
  AdminUser,
} = require('../models');
const { AppError, asyncHandler } = require('../middleware/errors');
const { validate } = require('../middleware/validate');
const { verifyCsrf } = require('../middleware/csrf');
const { loginLimiter } = require('../middleware/rateLimit');
const { requireAdminApi, requireRole } = require('../middleware/auth');
const { recordAudit } = require('../services/audit.service');
const {
  ownerMarkBookingPaid,
  cancelBookingByAdmin,
  moveBookingToTrip,
  verifyAndCheckInTicket,
  buildTripManifest,
  generateManifestCsv,
  generateManifestPdfBuffer,
  getAdminDashboardSummary,
  getReportsSummary,
} = require('../services/admin.service');
const {
  notifyTripScheduleChange,
  sendBulkTripSms,
} = require('../services/notification.service');
const { attemptDelivery } = require('../services/sms/sms.service');
const { parseAccraDateTime, ghsToPesewas, formatPesewas } = require('../utils/time');
const { reconcileTripCounters } = require('../services/booking.service');
const { getSharedBus } = require('../services/capacity.service');

const router = express.Router();
const oid = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID');

// --- Auth ---
const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

router.post(
  '/auth/login',
  verifyCsrf,
  loginLimiter,
  validate(loginSchema),
  asyncHandler(async (req, res) => {
    const email = req.body.email.toLowerCase();
    const user = await AdminUser.findOne({ email, isActive: true }).select('+passwordHash');
    if (!user) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }
    const ok = await bcrypt.compare(req.body.password, user.passwordHash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }

    user.lastLoginAt = new Date();
    await user.save();

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ error: { code: 'SESSION_ERROR', message: 'Login failed.' } });
      }
      req.session.adminUserId = String(user._id);
      req.session.csrfToken = require('../utils/crypto').generateOpaqueToken(24);
      res.json({
        ok: true,
        csrfToken: req.session.csrfToken,
        user: { _id: String(user._id), name: user.name, email: user.email, role: user.role },
      });
    });
  })
);

router.post('/auth/logout', verifyCsrf, (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('apx_sid');
    res.json({ ok: true });
  });
});

// Require authenticated admin for everything below
router.use(requireAdminApi);

router.get('/auth/me', (req, res) => {
  res.json({ user: req.admin });
});

router.get('/dashboard', asyncHandler(async (_req, res) => {
  const summary = await getAdminDashboardSummary();
  res.json({ summary });
}));

// --- Stops CRUD ---
const stopSchema = z.object({
  name: z.string().trim().min(2).max(80),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9-]+$/).optional(),
  landmark: z.string().trim().max(160).optional().default(''),
  defaultOrder: z.coerce.number().int().min(0).default(0),
  isActive: z.boolean().optional().default(true),
});

router.get('/stops', asyncHandler(async (_req, res) => {
  const stops = await Stop.find().sort({ defaultOrder: 1, name: 1 }).lean();
  res.json({ stops });
}));

router.post('/stops', verifyCsrf, validate(stopSchema), asyncHandler(async (req, res) => {
  const slug = req.body.slug || req.body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const stop = await Stop.create({ ...req.body, slug });
  await recordAudit({ actor: req.admin, action: 'stop.create', entityType: 'Stop', entityId: stop._id, after: stop.toObject(), req });
  res.status(201).json({ stop });
}));

router.put('/stops/:id', verifyCsrf, validate(stopSchema.partial()), asyncHandler(async (req, res) => {
  const before = await Stop.findById(req.params.id).lean();
  if (!before) throw new AppError(404, 'STOP_NOT_FOUND', 'Stop not found.');
  const stop = await Stop.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true, runValidators: true });
  await recordAudit({ actor: req.admin, action: 'stop.update', entityType: 'Stop', entityId: stop._id, before, after: stop.toObject(), req });
  res.json({ stop });
}));

// --- Locations (Homepage From / Destination dropdown options) ---
function slugify(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

const locationSchema = z.object({
  name: z.string().trim().min(2).max(80),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9-]+$/).optional(),
  order: z.coerce.number().int().min(0).optional().default(0),
  isActive: z.boolean().optional().default(true),
});

router.get('/locations', asyncHandler(async (_req, res) => {
  const locations = await Location.find().sort({ order: 1, name: 1 }).lean();
  res.json({ locations });
}));

router.post('/locations', verifyCsrf, validate(locationSchema), asyncHandler(async (req, res) => {
  const slug = req.body.slug || slugify(req.body.name);
  if (!slug) throw new AppError(400, 'INVALID_LOCATION', 'Location name must include letters or numbers.');
  const exists = await Location.findOne({ slug });
  if (exists) throw new AppError(409, 'LOCATION_EXISTS', 'This location already exists.');
  const location = await Location.create({ ...req.body, slug });
  await recordAudit({ actor: req.admin, action: 'location.create', entityType: 'Location', entityId: location._id, after: location.toObject(), req });
  res.status(201).json({ location });
}));

router.put('/locations/:id', verifyCsrf, validate(locationSchema.partial()), asyncHandler(async (req, res) => {
  const location = await Location.findById(req.params.id);
  if (!location) throw new AppError(404, 'LOCATION_NOT_FOUND', 'Location not found.');
  const before = location.toObject();
  const oldName = location.name;
  if (req.body.name && !req.body.slug) {
    location.slug = slugify(req.body.name);
    const clash = await Location.findOne({ slug: location.slug, _id: { $ne: location._id } });
    if (clash) throw new AppError(409, 'LOCATION_EXISTS', 'Another location already uses this name.');
  }
  Object.assign(location, req.body);
  await location.save();

  // Keep route endpoints in sync when a location is renamed so homepage searches still match
  if (req.body.name && req.body.name !== oldName) {
    const pattern = new RegExp(`^${oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    await Route.updateMany({ origin: pattern }, { $set: { origin: location.name } });
    await Route.updateMany({ destination: pattern }, { $set: { destination: location.name } });
  }

  await recordAudit({ actor: req.admin, action: 'location.update', entityType: 'Location', entityId: location._id, before, after: location.toObject(), req });
  res.json({ location });
}));

router.delete('/locations/:id', verifyCsrf, asyncHandler(async (req, res) => {
  const location = await Location.findById(req.params.id);
  if (!location) throw new AppError(404, 'LOCATION_NOT_FOUND', 'Location not found.');
  const usedByRoute = await Route.findOne({
    $or: [
      { origin: new RegExp(`^${location.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      { destination: new RegExp(`^${location.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
    ],
  }).lean();
  if (usedByRoute) {
    throw new AppError(
      409,
      'LOCATION_IN_USE',
      `Cannot delete "${location.name}" while it is used by route "${usedByRoute.name}". Deactivate it instead or update the route.`
    );
  }
  await recordAudit({ actor: req.admin, action: 'location.delete', entityType: 'Location', entityId: location._id, before: location.toObject(), req });
  await location.deleteOne();
  res.json({ ok: true });
}));

// --- Routes CRUD ---
const routeStopInput = z.object({
  stopId: oid,
  order: z.coerce.number().int().min(0),
  canPickup: z.boolean().default(true),
  canDropoff: z.boolean().default(true),
  isActive: z.boolean().default(true),
});

const routeSchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]+$/),
  origin: z.string().trim().min(2).max(80),
  destination: z.string().trim().min(2).max(80),
  stops: z.array(routeStopInput).default([]),
  isActive: z.boolean().optional().default(true),
});

router.get('/routes', asyncHandler(async (_req, res) => {
  const routes = await Route.find().sort({ name: 1 }).lean();
  res.json({ routes });
}));

router.post('/routes', verifyCsrf, validate(routeSchema), asyncHandler(async (req, res) => {
  const route = await Route.create(req.body);
  await recordAudit({ actor: req.admin, action: 'route.create', entityType: 'Route', entityId: route._id, after: route.toObject(), req });
  res.status(201).json({ route });
}));

router.put('/routes/:id', verifyCsrf, validate(routeSchema.partial()), asyncHandler(async (req, res) => {
  const doc = await Route.findById(req.params.id);
  if (!doc) throw new AppError(404, 'ROUTE_NOT_FOUND', 'Route not found.');
  const before = doc.toObject();
  Object.assign(doc, req.body);
  await doc.save();
  await recordAudit({ actor: req.admin, action: 'route.update', entityType: 'Route', entityId: doc._id, before, after: doc.toObject(), req });
  res.json({ route: doc });
}));

// --- Single Shared Bus Configuration ---
// One bus (fleet) serves every route. Admin configures bus count and seats per bus;
// capacity = busCount * seatsPerBus and available seats are shared across all trips.
const busSchema = z.object({
  name: z.string().trim().min(2).max(100).default('Apex Transit Bus'),
  plateNumber: z.string().trim().max(30).optional().default(''),
  busCount: z.coerce.number().int().min(1).max(20).default(1),
  seatsPerBus: z.coerce.number().int().min(1).max(60).default(45),
});

function busPayload(doc) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  return {
    ...obj,
    remainingSeats: Math.max(0, (obj.capacity || 0) - (obj.heldCount || 0) - (obj.bookedCount || 0)),
    availableSeats: Math.max(0, (obj.capacity || 0) - (obj.heldCount || 0) - (obj.bookedCount || 0)),
  };
}

router.get('/buses', asyncHandler(async (_req, res) => {
  const bus = await getSharedBus();
  res.json({ bus: busPayload(bus), buses: [busPayload(bus)] });
}));

async function applySharedBus(bus) {
  // Single bus serves every route: keep all trip capacities and references in sync
  await Trip.updateMany({}, { $set: { busId: bus._id, capacity: bus.capacity } });
  await Bus.updateMany({ _id: { $ne: bus._id } }, { $set: { isActive: false } });
}

router.post('/buses', verifyCsrf, validate(busSchema), asyncHandler(async (req, res) => {
  // Upsert the single shared bus instead of creating multiple bus records
  let bus = await Bus.findOne().sort({ createdAt: 1 });
  const before = bus
    ? { name: bus.name, busCount: bus.busCount, seatsPerBus: bus.seatsPerBus, capacity: bus.capacity }
    : null;

  if (bus) {
    // Clear custom layout so the pre-validate hook rebuilds it for the new capacity
    Object.assign(bus, { ...req.body, isActive: true, seats: [], layoutRows: undefined, layoutCols: undefined });
    try {
      await bus.save();
    } catch (err) {
      throw new AppError(409, 'CAPACITY_IN_USE', err.message || 'Cannot reduce capacity below booked and held seats.');
    }
    await applySharedBus(bus);
    await recordAudit({ actor: req.admin, action: 'bus.update', entityType: 'Bus', entityId: bus._id, before, after: { name: bus.name, busCount: bus.busCount, seatsPerBus: bus.seatsPerBus, capacity: bus.capacity }, req });
    res.json({ bus: busPayload(bus), created: false });
    return;
  }

  bus = await Bus.create(req.body);
  await applySharedBus(bus);
  await recordAudit({ actor: req.admin, action: 'bus.create', entityType: 'Bus', entityId: bus._id, after: { name: bus.name, busCount: bus.busCount, seatsPerBus: bus.seatsPerBus, capacity: bus.capacity }, req });
  res.status(201).json({ bus: busPayload(bus), created: true });
}));

router.put(
  '/buses/gps',
  verifyCsrf,
  validate(z.object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
    updatedBy: z.string().trim().max(60).optional(),
  })),
  asyncHandler(async (req, res) => {
    const bus = await getSharedBus();
    const before = bus.gps ? { ...bus.gps } : null;
    bus.gps = {
      lat: req.body.lat,
      lng: req.body.lng,
      updatedAt: new Date(),
      updatedBy: req.body.updatedBy || String(req.admin.email || req.admin.name || 'admin'),
    };
    await bus.save();
    await recordAudit({
      actor: req.admin,
      action: 'bus.gps_update',
      entityType: 'Bus',
      entityId: bus._id,
      before,
      after: bus.gps,
      req,
    });
    res.json({ ok: true, gps: bus.gps });
  })
);

router.put('/buses/:id', verifyCsrf, validate(busSchema.partial()), asyncHandler(async (req, res) => {
  const bus = await Bus.findById(req.params.id);
  if (!bus) throw new AppError(404, 'BUS_NOT_FOUND', 'Bus not found.');
  const before = { name: bus.name, busCount: bus.busCount, seatsPerBus: bus.seatsPerBus, capacity: bus.capacity };
  if (req.body.busCount !== undefined || req.body.seatsPerBus !== undefined) {
    bus.seats = [];
    bus.layoutRows = undefined;
    bus.layoutCols = undefined;
  }
  Object.assign(bus, req.body, { isActive: true });
  try {
    await bus.save();
  } catch (err) {
    throw new AppError(409, 'CAPACITY_IN_USE', err.message || 'Cannot reduce capacity below booked and held seats.');
  }
  await applySharedBus(bus);
  await recordAudit({ actor: req.admin, action: 'bus.update', entityType: 'Bus', entityId: bus._id, before, after: { name: bus.name, busCount: bus.busCount, seatsPerBus: bus.seatsPerBus, capacity: bus.capacity }, req });
  res.json({ bus: busPayload(bus) });
}));

// --- Trips CRUD + Schedule Change / Cancel ---
const createTripSchema = z.object({
  routeId: oid,
  busId: oid.optional(),
  departureDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  departureTime: z.string().regex(/^\d{2}:\d{2}$/),
  fareGhs: z.union([z.string(), z.number()]).optional(),
  farePesewas: z.coerce.number().int().min(100).optional(),
  bookingCloseMinutesBefore: z.coerce.number().int().min(0).max(1440).optional(),
  seatCutoffMinutesBefore: z.coerce.number().int().min(0).max(1440).optional(),
});

router.get('/trips', asyncHandler(async (_req, res) => {
  const [trips, bus] = await Promise.all([
    Trip.find()
      .populate('routeId', 'name code')
      .populate('busId', 'name plateNumber capacity')
      .sort({ departureAt: -1 })
      .limit(100)
      .lean(),
    getSharedBus(),
  ]);
  const remaining = Math.max(0, bus.capacity - bus.heldCount - bus.bookedCount);

  res.json({
    trips: trips.map((t) => ({
      ...t,
      fareFormatted: formatPesewas(t.farePesewas),
      capacity: bus.capacity,
      remainingPlaces: remaining,
      availableSeats: remaining,
    })),
  });
}));

router.post('/trips', verifyCsrf, validate(createTripSchema), asyncHandler(async (req, res) => {
  const [route, bus, settings] = await Promise.all([
    Route.findById(req.body.routeId).lean(),
    req.body.busId ? Bus.findById(req.body.busId).lean() : getSharedBus(),
    Setting.findOne({ key: 'global' }).lean(),
  ]);
  if (!route) throw new AppError(404, 'ROUTE_NOT_FOUND', 'Route not found.');
  if (!bus) throw new AppError(404, 'BUS_NOT_FOUND', 'Bus not found.');

  const farePesewas = req.body.farePesewas !== undefined
    ? req.body.farePesewas
    : ghsToPesewas(req.body.fareGhs);

  const departureAt = parseAccraDateTime(req.body.departureDate, req.body.departureTime);
  const closeMin = req.body.bookingCloseMinutesBefore ?? (settings ? settings.defaultBookingCloseMinutes : 30);
  const cutoffMin = req.body.seatCutoffMinutesBefore ?? (settings ? settings.defaultSeatCutoffMinutes : 120);

  const trip = await Trip.create({
    routeId: route._id,
    busId: bus._id,
    departureDate: req.body.departureDate,
    departureTime: req.body.departureTime,
    departureAt,
    bookingClosesAt: new Date(departureAt.getTime() - closeMin * 60000),
    seatSelectionCutoffAt: new Date(departureAt.getTime() - cutoffMin * 60000),
    farePesewas,
    capacity: bus.capacity,
    heldCount: 0,
    bookedCount: 0,
    status: 'scheduled',
  });

  await recordAudit({ actor: req.admin, action: 'trip.create', entityType: 'Trip', entityId: trip._id, after: trip.toObject(), req });
  res.status(201).json({ trip });
}));

router.post(
  '/trips/:id/reschedule',
  verifyCsrf,
  validate(z.object({
    departureDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    departureTime: z.string().regex(/^\d{2}:\d{2}$/),
    reason: z.string().trim().min(3).max(240),
  })),
  asyncHandler(async (req, res) => {
    const trip = await Trip.findById(req.params.id);
    if (!trip) throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
    const before = { departureDate: trip.departureDate, departureTime: trip.departureTime };
    const newDep = parseAccraDateTime(req.body.departureDate, req.body.departureTime);
    const closeOffset = trip.departureAt.getTime() - trip.bookingClosesAt.getTime();
    const cutoffOffset = trip.departureAt.getTime() - trip.seatSelectionCutoffAt.getTime();

    trip.departureDate = req.body.departureDate;
    trip.departureTime = req.body.departureTime;
    trip.departureAt = newDep;
    trip.bookingClosesAt = new Date(newDep.getTime() - Math.max(0, closeOffset));
    trip.seatSelectionCutoffAt = new Date(newDep.getTime() - Math.max(0, cutoffOffset));
    trip.delayNote = req.body.reason;
    trip.reminder24hSentAt = null;
    trip.reminder2hSentAt = null;
    await trip.save();

    await recordAudit({
      actor: req.admin,
      action: 'trip.reschedule',
      entityType: 'Trip',
      entityId: trip._id,
      reason: req.body.reason,
      before,
      after: { departureDate: trip.departureDate, departureTime: trip.departureTime },
      req,
    });

    const sms = await notifyTripScheduleChange({
      tripId: trip._id,
      eventId: `resched_${Date.now()}`,
      customMessage: `Trip rescheduled to ${trip.departureDate} at ${trip.departureTime} GMT. Note: ${req.body.reason}`,
    });

    res.json({ trip, smsNotified: sms.sent });
  })
);

router.post(
  '/trips/:id/cancel',
  verifyCsrf,
  validate(z.object({ reason: z.string().trim().min(3).max(240) })),
  asyncHandler(async (req, res) => {
    const trip = await Trip.findById(req.params.id);
    if (!trip) throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
    const before = { status: trip.status };
    trip.status = 'cancelled';
    trip.delayNote = req.body.reason;
    await trip.save();

    await recordAudit({
      actor: req.admin,
      action: 'trip.cancel',
      entityType: 'Trip',
      entityId: trip._id,
      reason: req.body.reason,
      before,
      after: { status: 'cancelled' },
      req,
    });

    const sms = await notifyTripScheduleChange({
      tripId: trip._id,
      eventId: `cancel_${Date.now()}`,
      customMessage: `Trip on ${trip.departureDate} at ${trip.departureTime} GMT has been CANCELLED. Reason: ${req.body.reason}. Support will contact you regarding refunds/rebooking.`,
    });

    res.json({ trip, smsNotified: sms.sent });
  })
);

router.post('/trips/:id/reconcile', verifyCsrf, asyncHandler(async (req, res) => {
  const result = await reconcileTripCounters(req.params.id);
  res.json({ result });
}));

// --- Live Seat Map ---
router.get('/trips/:id/seat-map', asyncHandler(async (req, res) => {
  const trip = await Trip.findById(req.params.id).populate('routeId', 'name').lean();
  if (!trip) throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
  const bus = await Bus.findById(trip.busId).lean();
  const tickets = await Ticket.find({ tripId: trip._id, status: 'active' })
    .populate('pickupStopId', 'name')
    .populate('dropoffStopId', 'name')
    .lean();

  const bySeat = new Map();
  for (const t of tickets) {
    if (t.seatLabel) {
      bySeat.set(t.seatLabel, {
        ticketNumber: t.ticketNumber,
        passengerName: t.passengerName,
        phoneE164: t.phoneE164,
        pickup: t.pickupStopId ? t.pickupStopId.name : '',
        dropoff: t.dropoffStopId ? t.dropoffStopId.name : '',
        checkedInAt: t.checkedInAt,
      });
    }
  }

  const cells = (bus ? bus.seats : []).map((c) => ({
    ...c,
    occupant: c.type === 'seat' ? (bySeat.get(c.label) || null) : null,
  }));

  res.json({
    trip: {
      _id: String(trip._id),
      routeName: trip.routeId ? trip.routeId.name : '',
      departureDate: trip.departureDate,
      departureTime: trip.departureTime,
      capacity: trip.capacity,
      bookedCount: trip.bookedCount,
      heldCount: trip.heldCount,
    },
    layout: {
      rows: bus ? bus.layoutRows : 0,
      cols: bus ? bus.layoutCols : 0,
      cells,
    },
    unassignedTickets: tickets.filter((t) => !t.seatLabel).map((t) => ({
      ticketNumber: t.ticketNumber,
      passengerName: t.passengerName,
      phoneE164: t.phoneE164,
    })),
  });
}));

// --- Passenger Manifest (JSON / CSV / PDF) ---
router.get('/trips/:id/manifest', asyncHandler(async (req, res) => {
  const manifest = await buildTripManifest(req.params.id);
  const format = String(req.query.format || 'json').toLowerCase();

  if (format === 'csv') {
    const csv = generateManifestCsv(manifest);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="manifest-${manifest.trip.departureDate}.csv"`);
    return res.send(csv);
  }
  if (format === 'pdf') {
    const pdf = await generateManifestPdfBuffer(manifest);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="manifest-${manifest.trip.departureDate}.pdf"`);
    return res.send(pdf);
  }
  return res.json(manifest);
}));

// --- Bookings search & actions ---
router.get('/bookings', asyncHandler(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const tripId = typeof req.query.tripId === 'string' ? req.query.tripId.trim() : '';

  const filter = {};
  if (status) filter.status = status;
  if (tripId && /^[0-9a-fA-F]{24}$/.test(tripId)) filter.tripId = tripId;
  if (q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { bookingRef: new RegExp(safe, 'i') },
      { contactName: new RegExp(safe, 'i') },
      { phoneE164: new RegExp(safe, 'i') },
    ];
  }

  const bookings = await Booking.find(filter)
    .populate('routeId', 'name')
    .populate('tripId', 'departureDate departureTime')
    .populate('pickupStopId', 'name')
    .populate('dropoffStopId', 'name')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  res.json({
    bookings: bookings.map((b) => ({
      ...b,
      totalFormatted: formatPesewas(b.totalAmountPesewas),
    })),
  });
}));

router.post(
  '/bookings/:id/mark-paid',
  verifyCsrf,
  requireRole('owner'),
  validate(z.object({ reason: z.string().trim().min(5, 'Recorded reason is required (min 5 characters)').max(400) })),
  asyncHandler(async (req, res) => {
    const result = await ownerMarkBookingPaid({
      bookingId: req.params.id,
      reason: req.body.reason,
      admin: req.admin,
      req,
    });
    res.json({ ok: true, booking: result.booking, paymentReference: result.paymentReference });
  })
);

router.post(
  '/bookings/:id/cancel',
  verifyCsrf,
  validate(z.object({ reason: z.string().trim().min(3).max(300) })),
  asyncHandler(async (req, res) => {
    const booking = await cancelBookingByAdmin({
      bookingId: req.params.id,
      reason: req.body.reason,
      admin: req.admin,
      req,
    });
    res.json({ ok: true, booking });
  })
);

router.post(
  '/bookings/:id/move',
  verifyCsrf,
  validate(z.object({
    targetTripId: oid,
    pickupStopId: oid.optional(),
    dropoffStopId: oid.optional(),
    reason: z.string().trim().min(3).max(300),
  })),
  asyncHandler(async (req, res) => {
    const result = await moveBookingToTrip({
      bookingId: req.params.id,
      ...req.body,
      admin: req.admin,
      req,
    });
    res.json({ ok: true, booking: result.booking });
  })
);

// --- QR Check-in ---
router.post(
  '/checkin/verify',
  verifyCsrf,
  validate(z.object({
    qrToken: z.string().optional().default(''),
    ticketNumber: z.string().optional().default(''),
    tripId: oid.optional().or(z.literal('')),
  })),
  asyncHandler(async (req, res) => {
    const ticket = await verifyAndCheckInTicket({
      qrToken: req.body.qrToken,
      ticketNumber: req.body.ticketNumber,
      tripId: req.body.tripId || null,
      admin: req.admin,
      req,
    });
    res.json({ ok: true, ticket });
  })
);

// --- Payments needing attention ---
router.get('/payments/attention', asyncHandler(async (_req, res) => {
  const payments = await Payment.find({ needsAttention: true })
    .populate('bookingId', 'bookingRef contactName phoneE164 status')
    .sort({ attentionResolvedAt: 1, createdAt: -1 })
    .limit(100)
    .lean();
  res.json({ payments });
}));

router.post(
  '/payments/:id/resolve',
  verifyCsrf,
  validate(z.object({ note: z.string().trim().min(3).max(400), markRefunded: z.boolean().optional().default(false) })),
  asyncHandler(async (req, res) => {
    const pmt = await Payment.findById(req.params.id);
    if (!pmt) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
    const before = { status: pmt.status, attentionResolvedAt: pmt.attentionResolvedAt };
    pmt.attentionResolvedAt = new Date();
    pmt.attentionResolvedBy = req.admin._id;
    pmt.attentionNote = req.body.note;
    if (req.body.markRefunded) {
      pmt.status = 'refunded';
      await Booking.updateOne({ _id: pmt.bookingId, status: 'refund_pending' }, { $set: { status: 'refunded' } });
    }
    await pmt.save();
    await recordAudit({
      actor: req.admin,
      action: 'payment.resolve_attention',
      entityType: 'Payment',
      entityId: pmt._id,
      reason: req.body.note,
      before,
      after: { status: pmt.status, attentionResolvedAt: pmt.attentionResolvedAt },
      req,
    });
    res.json({ ok: true, payment: pmt });
  })
);

// --- Reports ---
router.get('/reports/summary', asyncHandler(async (req, res) => {
  const from = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : null;
  const to = typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : null;
  const report = await getReportsSummary({ from, to });
  res.json(report);
}));

// --- SMS Logs & Bulk SMS ---
router.get('/sms-logs', asyncHandler(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const filter = status ? { status } : {};
  const logs = await SmsLog.find(filter).sort({ createdAt: -1 }).limit(150).lean();
  res.json({ logs });
}));

router.post('/sms-logs/:id/retry', verifyCsrf, asyncHandler(async (req, res) => {
  const doc = await SmsLog.findById(req.params.id);
  if (!doc) throw new AppError(404, 'SMS_LOG_NOT_FOUND', 'SMS log not found.');
  if (doc.type === 'otp_verification') {
    throw new AppError(400, 'CANNOT_RETRY_OTP', 'OTP messages cannot be retried manually.');
  }
  const outcome = await attemptDelivery(doc);
  await recordAudit({ actor: req.admin, action: 'sms.retry', entityType: 'SmsLog', entityId: doc._id, after: { status: doc.status }, req });
  res.json({ ok: !outcome.error, log: outcome.log });
}));

router.post(
  '/trips/:id/bulk-sms',
  verifyCsrf,
  validate(z.object({
    message: z.string().trim().min(5).max(400),
    audience: z.enum(['paid', 'reserved', 'all_active']).default('paid'),
  })),
  asyncHandler(async (req, res) => {
    const trip = await Trip.findById(req.params.id).lean();
    if (!trip) throw new AppError(404, 'TRIP_NOT_FOUND', 'Trip not found.');
    const batchId = `${Date.now()}`;
    const result = await sendBulkTripSms({
      tripId: trip._id,
      message: req.body.message,
      batchId,
      audience: req.body.audience,
    });
    await recordAudit({
      actor: req.admin,
      action: 'trip.bulk_sms',
      entityType: 'Trip',
      entityId: trip._id,
      reason: req.body.message,
      after: { ...result, audience: req.body.audience },
      req,
    });
    res.json({ ok: true, ...result });
  })
);

// --- Audit Logs ---
router.get('/audit-logs', asyncHandler(async (_req, res) => {
  const logs = await AuditLog.find().sort({ createdAt: -1 }).limit(150).lean();
  res.json({ logs });
}));

// --- Settings & Support Contacts ---
const settingsSchema = z.object({
  checkoutHoldMinutes: z.coerce.number().int().min(5).max(120),
  reservationHours: z.coerce.number().int().min(1).max(72),
  defaultSeatCutoffMinutes: z.coerce.number().int().min(0).max(1440),
  defaultBookingCloseMinutes: z.coerce.number().int().min(0).max(1440),
  maxSeatsPerBooking: z.coerce.number().int().min(1).max(20),
  senderId: z.string().trim().min(1).max(11),
  freePerksText: z.string().trim().min(2).max(200),
  supportContacts: z.array(
    z.object({
      name: z.string().trim().min(1).max(60),
      phone: z.string().trim().min(7).max(20),
      order: z.coerce.number().int().min(0).default(0),
    })
  ),
});

router.get('/settings', asyncHandler(async (_req, res) => {
  const settings = await Setting.findOne({ key: 'global' }).lean();
  res.json({ settings });
}));

router.put('/settings', verifyCsrf, validate(settingsSchema), asyncHandler(async (req, res) => {
  const before = await Setting.findOne({ key: 'global' }).lean();
  const settings = await Setting.findOneAndUpdate(
    { key: 'global' },
    { $set: { key: 'global', ...req.body } },
    { upsert: true, new: true, runValidators: true }
  );
  await recordAudit({ actor: req.admin, action: 'settings.update', entityType: 'Setting', entityId: 'global', before, after: settings.toObject(), req });
  res.json({ settings });
}));

// --- Staff Management (Owner only) ---
router.get('/users', requireRole('owner'), asyncHandler(async (_req, res) => {
  const users = await AdminUser.find().select('name email role isActive lastLoginAt createdAt').sort({ createdAt: 1 }).lean();
  res.json({ users });
}));

router.post(
  '/users',
  verifyCsrf,
  requireRole('owner'),
  validate(z.object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email(),
    password: z.string().min(8).max(100),
    role: z.enum(['owner', 'staff']).default('staff'),
  })),
  asyncHandler(async (req, res) => {
    const passwordHash = await bcrypt.hash(req.body.password, 12);
    const user = await AdminUser.create({
      name: req.body.name,
      email: req.body.email.toLowerCase(),
      passwordHash,
      role: req.body.role,
      isActive: true,
    });
    await recordAudit({
      actor: req.admin,
      action: 'admin_user.create',
      entityType: 'AdminUser',
      entityId: user._id,
      after: { name: user.name, email: user.email, role: user.role },
      req,
    });
    res.status(201).json({
      user: { _id: String(user._id), name: user.name, email: user.email, role: user.role, isActive: user.isActive },
    });
  })
);

module.exports = router;
