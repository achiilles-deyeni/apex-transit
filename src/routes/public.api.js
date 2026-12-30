'use strict';

const express = require('express');
const { z } = require('zod');
const { Route, Stop, Bus } = require('../models');
const { env } = require('../config/env');
const { AppError, asyncHandler } = require('../middleware/errors');
const { validate } = require('../middleware/validate');
const { verifyCsrf } = require('../middleware/csrf');
const {
  otpRequestLimiter,
  otpVerifyLimiter,
  bookingLimiter,
  paymentLimiter,
} = require('../middleware/rateLimit');
const {
  initializePaystackPayment,
  verifyPaystackPayment,
} = require('../services/payment.service');
const {
  getSeatMapForToken,
  assignSeatsByToken,
} = require('../services/seat.service');
const {
  getTicketDataByViewToken,
} = require('../services/ticket.service');
const {
  requestOtp,
  verifyOtp,
  VERIFIED_SESSION_MINUTES,
  getVerifiedPhoneFromToken,
} = require('../services/otp.service');
const {
  getGlobalSettings,
  listAvailableTrips,
  getTripDetails,
  createHoldOrReservation,
  getBookingByAccessToken,
  getBookingsForVerifiedPhone,
} = require('../services/booking.service');
const { formatAccraDateTime, formatPesewas } = require('../utils/time');
const { getSharedBus } = require('../services/capacity.service');

const router = express.Router();

const OTP_COOKIE_BOOKING = 'apx_otp_booking';
const OTP_COOKIE_LOOKUP = 'apx_otp_lookup';

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

const objectIdString = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid identifier');

const otpRequestSchema = z.object({
  phone: z.string().min(9).max(20),
  purpose: z.enum(['booking', 'lookup']),
});

const otpVerifySchema = z.object({
  phone: z.string().min(9).max(20),
  purpose: z.enum(['booking', 'lookup']),
  code: z.string().regex(/^\d{6}$/, 'Verification code must be 6 digits'),
});

const emergencyContactSchema = z
  .object({
    name: z.string().trim().max(100).optional().default(''),
    phone: z.string().trim().max(25).optional().default(''),
    relationship: z.string().trim().max(40).optional().default(''),
  })
  .refine(
    (ec) => (!ec.name && !ec.phone && !ec.relationship) || (Boolean(ec.name) && Boolean(ec.phone)),
    { message: 'Please provide both the emergency contact name and phone number.', path: ['name'] }
  );

const createBookingSchema = z.object({
  tripId: objectIdString,
  pickupStopId: objectIdString,
  dropoffStopId: objectIdString,
  contactName: z.string().trim().min(2, 'Please enter your full name').max(100),
  email: z.string().trim().email('Invalid email address').max(160).optional().or(z.literal('')),
  emergencyContact: emergencyContactSchema.optional(),
  seatCount: z.coerce.number().int().min(1).max(20).default(1),
  bookingType: z.enum(['pay_now', 'reservation']),
});

router.get('/health', asyncHandler(async (_req, res) => {
  const mongoose = require('mongoose');
  const dbOk = mongoose.connection.readyState === 1;
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    timezone: 'Africa/Accra',
    timestamp: new Date().toISOString(),
  });
}));

router.get('/csrf-token', (req, res) => {
  res.json({ csrfToken: req.session ? req.session.csrfToken : '' });
});

router.get('/config/public', asyncHandler(async (_req, res) => {
  const settings = await getGlobalSettings();
  res.json({
    currency: 'GHS',
    timezone: 'Africa/Accra',
    checkoutHoldMinutes: settings.checkoutHoldMinutes,
    reservationHours: settings.reservationHours,
    maxSeatsPerBooking: settings.maxSeatsPerBooking,
    freePerksText: settings.freePerksText,
    supportContacts: (settings.supportContacts || []).sort((a, b) => a.order - b.order),
    googleMapsApiKey: env.GOOGLE_MAPS_API_KEY || '',
  });
}));

// Active stop points powering the homepage From / Destination dropdowns
router.get('/stops', asyncHandler(async (_req, res) => {
  const stops = await Stop.find({ isActive: true })
    .sort({ defaultOrder: 1, name: 1 })
    .select('name landmark defaultOrder')
    .lean();
  res.json({ stops });
}));

router.get('/tracking', asyncHandler(async (_req, res) => {
  const bus = await getSharedBus();
  res.json({
    bus: {
      name: bus.name,
      plateNumber: bus.plateNumber || '',
      capacity: bus.capacity,
      availableSeats: Math.max(0, bus.capacity - bus.heldCount - bus.bookedCount),
      gps: bus.gps || null,
    },
    serverTime: new Date().toISOString(),
  });
}));

router.get('/routes', asyncHandler(async (_req, res) => {
  const [routes, stops] = await Promise.all([
    Route.find({ isActive: true }).sort({ name: 1 }).lean(),
    Stop.find({ isActive: true }).lean(),
  ]);
  const stopMap = new Map(stops.map((s) => [String(s._id), s]));

  const payload = routes.map((r) => ({
    _id: String(r._id),
    name: r.name,
    code: r.code,
    origin: r.origin,
    destination: r.destination,
    stops: (r.stops || [])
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
      }),
  }));

  res.json({ routes: payload });
}));

router.get('/trips', asyncHandler(async (req, res) => {
  const routeId = typeof req.query.routeId === 'string' && req.query.routeId ? req.query.routeId : null;
  const from = typeof req.query.from === 'string' && req.query.from.trim() ? req.query.from.trim() : null;
  const destination = typeof req.query.destination === 'string' && req.query.destination.trim() ? req.query.destination.trim() : null;
  const date = typeof req.query.date === 'string' && req.query.date ? req.query.date : null;
  // When the user clicks "Find Trips" with no filters, show a small default set
  // of upcoming departures so they can pick from existing trips immediately.
  const hasFilters = Boolean(routeId || from || destination || date);
  const limit = hasFilters ? 0 : 6;

  if (routeId && !/^[0-9a-fA-F]{24}$/.test(routeId)) {
    throw new AppError(400, 'INVALID_ROUTE_ID', 'Invalid route filter.');
  }
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new AppError(400, 'INVALID_DATE', 'Date must be YYYY-MM-DD.');
  }

  const result = await listAvailableTrips({ routeId, from, destination, date, limit });
  // Backward-compatible shape: keep returning `trips` as the array.
  if (Array.isArray(result)) {
    res.json({ trips: result });
    return;
  }
  res.json({ trips: result.trips, totalCount: result.totalCount, limitApplied: result.limitApplied });
}));

router.get('/trips/:id', asyncHandler(async (req, res) => {
  const trip = await getTripDetails(req.params.id);
  res.json({ trip });
}));

router.post(
  '/otp/request',
  verifyCsrf,
  otpRequestLimiter,
  validate(otpRequestSchema),
  asyncHandler(async (req, res) => {
    const result = await requestOtp(req.body);
    res.json({
      ok: true,
      phoneE164: result.phoneE164,
      expiresAt: result.expiresAt,
      cooldownSeconds: result.cooldownSeconds,
      ...(result.devOtp ? { devOtp: result.devOtp } : {}),
    });
  })
);

router.post(
  '/otp/verify',
  verifyCsrf,
  otpVerifyLimiter,
  validate(otpVerifySchema),
  asyncHandler(async (req, res) => {
    const result = await verifyOtp(req.body);
    const cookieName = result.purpose === 'lookup' ? OTP_COOKIE_LOOKUP : OTP_COOKIE_BOOKING;
    res.cookie(cookieName, result.verifiedToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.NODE_ENV === 'production',
      maxAge: VERIFIED_SESSION_MINUTES * 60 * 1000,
      path: '/',
    });
    res.json({
      ok: true,
      phoneE164: result.phoneE164,
      purpose: result.purpose,
      expiresAt: result.verifiedSessionExpiresAt,
    });
  })
);

router.post(
  '/bookings',
  verifyCsrf,
  bookingLimiter,
  validate(createBookingSchema),
  asyncHandler(async (req, res) => {
    const otpToken = getCookie(req, OTP_COOKIE_BOOKING);
    const verifiedPhone = await getVerifiedPhoneFromToken(otpToken, 'booking');
    if (!verifiedPhone) {
      throw new AppError(
        401,
        'PHONE_VERIFICATION_REQUIRED',
        'Please verify your phone number by SMS code before booking.'
      );
    }

    const ec = req.body.emergencyContact;
    const emergencyContact =
      ec && (ec.name || ec.phone || ec.relationship) ? ec : null;

    const { booking, accessToken, trip, route } = await createHoldOrReservation({
      ...req.body,
      emergencyContact,
      phoneE164: verifiedPhone,
    });

    res.status(201).json({
      ok: true,
      booking: {
        _id: String(booking._id),
        bookingRef: booking.bookingRef,
        status: booking.status,
        bookingType: booking.bookingType,
        seatCount: booking.seatCount,
        unitFarePesewas: booking.unitFarePesewas,
        totalAmountPesewas: booking.totalAmountPesewas,
        totalFormatted: formatPesewas(booking.totalAmountPesewas),
        holdExpiresAt: booking.holdExpiresAt,
        holdExpiresFormatted: formatAccraDateTime(booking.holdExpiresAt),
        routeName: route.name,
        departureDate: trip.departureDate,
        departureTime: trip.departureTime,
      },
      accessToken,
      redirectUrl:
        booking.bookingType === 'reservation'
          ? `/reservations/${accessToken}`
          : null,
    });
  })
);

router.get(
  '/bookings/mine',
  asyncHandler(async (req, res) => {
    const otpToken = getCookie(req, OTP_COOKIE_LOOKUP);
    const verifiedPhone = await getVerifiedPhoneFromToken(otpToken, 'lookup');
    if (!verifiedPhone) {
      throw new AppError(
        401,
        'PHONE_VERIFICATION_REQUIRED',
        'Please verify your phone number with an SMS code to view your bookings.'
      );
    }
    const bookings = await getBookingsForVerifiedPhone(verifiedPhone);
    res.json({ phoneE164: verifiedPhone, bookings });
  })
);

router.get(
  '/bookings/:token/status',
  asyncHandler(async (req, res) => {
    const booking = await getBookingByAccessToken(req.params.token);
    res.json({
      booking: {
        bookingRef: booking.bookingRef,
        status: booking.status,
        bookingType: booking.bookingType,
        contactName: booking.contactName,
        seatCount: booking.seatCount,
        unitFarePesewas: booking.unitFarePesewas,
        totalAmountPesewas: booking.totalAmountPesewas,
        totalFormatted: formatPesewas(booking.totalAmountPesewas),
        holdExpiresAt: booking.holdExpiresAt,
        holdExpiresFormatted: formatAccraDateTime(booking.holdExpiresAt),
        paidAt: booking.paidAt,
        routeName: booking.routeId ? booking.routeId.name : '',
        departureDate: booking.tripId ? booking.tripId.departureDate : '',
        departureTime: booking.tripId ? booking.tripId.departureTime : '',
        departureAt: booking.tripId ? booking.tripId.departureAt : null,
        pickup: booking.pickupStopId ? booking.pickupStopId.name : '',
        dropoff: booking.dropoffStopId ? booking.dropoffStopId.name : '',
      },
    });
  })
);

const initPaymentSchema = z.object({
  accessToken: z.string().min(16).max(200),
});

router.post(
  '/payments/initialize',
  verifyCsrf,
  paymentLimiter,
  validate(initPaymentSchema),
  asyncHandler(async (req, res) => {
    const result = await initializePaystackPayment({
      accessToken: req.body.accessToken,
    });
    res.json({
      ok: true,
      payment: result,
    });
  })
);

router.get(
  '/payments/verify/:reference',
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const result = await verifyPaystackPayment(req.params.reference);
    res.json({
      ok: true,
      ...result,
    });
  })
);

const assignSeatsSchema = z.object({
  selections: z
    .array(
      z.object({
        ticketId: objectIdString,
        seatLabel: z.string().trim().min(1).max(10),
        passengerName: z.string().trim().min(2).max(100).optional().or(z.literal('')),
      })
    )
    .min(1)
    .max(20),
});

router.get(
  '/seats/:token/map',
  asyncHandler(async (req, res) => {
    const data = await getSeatMapForToken(req.params.token);
    res.json(data);
  })
);

router.post(
  '/seats/:token/select',
  verifyCsrf,
  validate(assignSeatsSchema),
  asyncHandler(async (req, res) => {
    const result = await assignSeatsByToken({
      rawToken: req.params.token,
      selections: req.body.selections,
    });
    res.json({ ok: true, ...result });
  })
);

router.get(
  '/tickets/:token',
  asyncHandler(async (req, res) => {
    const data = await getTicketDataByViewToken(req.params.token);
    res.json({
      ticket: {
        ticketNumber: data.ticketNumber,
        bookingRef: data.bookingRef,
        passengerName: data.passengerName,
        routeName: data.routeName,
        origin: data.origin,
        destination: data.destination,
        departureDateFormatted: data.departureDateFormatted,
        departureTimeFormatted: data.departureTimeFormatted,
        seatLabel: data.seatLabel,
        pickupName: data.pickupName,
        dropoffName: data.dropoffName,
        amountPesewas: data.amountPesewas,
        amountFormatted: data.amountFormatted,
        paymentStatus: data.paymentStatus,
        ticketStatus: data.ticketStatus,
        qrDataUrl: data.qrDataUrl,
      },
    });
  })
);

module.exports = router;
