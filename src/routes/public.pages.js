'use strict';

const express = require('express');
const { asyncHandler, AppError } = require('../middleware/errors');
const { Route, Stop } = require('../models');
const {
  getGlobalSettings,
  getTripDetails,
  getBookingByAccessToken,
} = require('../services/booking.service');
const { getSeatMapForToken } = require('../services/seat.service');
const {
  getTicketDataByViewToken,
  generateTicketPdfBuffer,
} = require('../services/ticket.service');
const {
  formatAccraDate,
  formatAccraDateTime,
  formatAccraTime,
  formatPesewas,
} = require('../utils/time');

const router = express.Router();

// Populate shared brand/support locals for public views
router.use(asyncHandler(async (_req, res, next) => {
  const settings = await getGlobalSettings();
  res.locals.supportContacts = (settings.supportContacts || []).sort((a, b) => a.order - b.order);
  res.locals.freePerksText = settings.freePerksText || 'Enjoy free luggage and snacks on every trip.';
  res.locals.settings = settings;
  next();
}));

router.get('/', asyncHandler(async (_req, res) => {
  const [stops, routes] = await Promise.all([
    Stop.find({ isActive: true }).sort({ defaultOrder: 1, name: 1 }).lean(),
    Route.find({ isActive: true }).sort({ name: 1 }).lean(),
  ]);
  res.render('public/index', {
    title: 'Book Your Seat',
    stops,
    routes,
  });
}));

router.get('/track', (_req, res) => {
  res.render('public/track', {
    title: 'Live Bus Tracking',
  });
});

router.get('/book/:tripId', asyncHandler(async (req, res) => {
  const trip = await getTripDetails(req.params.tripId);
  res.render('public/book', {
    title: `Book — ${trip.routeName}`,
    trip,
    preselectFrom: typeof req.query.from === 'string' ? req.query.from : '',
    preselectDestination: typeof req.query.destination === 'string' ? req.query.destination : '',
    departureDateFormatted: formatAccraDate(trip.departureAt),
    departureTimeFormatted: formatAccraTime(trip.departureAt),
  });
}));

router.get('/bookings/lookup', (_req, res) => {
  res.render('public/lookup', {
    title: 'Find My Booking',
  });
});

router.get('/reservations/:token', asyncHandler(async (req, res) => {
  const booking = await getBookingByAccessToken(req.params.token);
  res.render('public/reservation', {
    title: `Reservation ${booking.bookingRef}`,
    token: req.params.token,
    booking: {
      bookingRef: booking.bookingRef,
      status: booking.status,
      bookingType: booking.bookingType,
      contactName: booking.contactName,
      seatCount: booking.seatCount,
      totalFormatted: formatPesewas(booking.totalAmountPesewas),
      holdExpiresAtIso: booking.holdExpiresAt.toISOString(),
      holdExpiresFormatted: formatAccraDateTime(booking.holdExpiresAt),
      routeName: booking.routeId ? booking.routeId.name : '',
      departureDateFormatted: booking.tripId ? formatAccraDate(booking.tripId.departureAt) : '',
      departureTimeFormatted: booking.tripId ? formatAccraTime(booking.tripId.departureAt) : '',
      pickup: booking.pickupStopId ? booking.pickupStopId.name : '',
      dropoff: booking.dropoffStopId ? booking.dropoffStopId.name : '',
    },
  });
}));

router.get('/payment/callback', (req, res) => {
  res.render('public/payment-callback', {
    title: 'Confirming Payment',
    reference: typeof req.query.ref === 'string' ? req.query.ref : (typeof req.query.reference === 'string' ? req.query.reference : ''),
    bookingToken: typeof req.query.booking === 'string' ? req.query.booking : '',
  });
});

router.get('/seats/:token', asyncHandler(async (req, res) => {
  const seatData = await getSeatMapForToken(req.params.token);
  res.render('public/seats', {
    title: `Select Seat — ${seatData.booking.bookingRef}`,
    token: req.params.token,
    seatData,
  });
}));

router.get('/tickets/:token', asyncHandler(async (req, res) => {
  const ticket = await getTicketDataByViewToken(req.params.token);
  res.render('public/ticket', {
    title: `Ticket ${ticket.ticketNumber}`,
    token: req.params.token,
    ticket,
  });
}));

router.get('/tickets/:token/pdf', asyncHandler(async (req, res) => {
  const ticket = await getTicketDataByViewToken(req.params.token);
  const pdfBuffer = await generateTicketPdfBuffer(ticket);
  if (!pdfBuffer || pdfBuffer.length === 0) {
    throw new AppError(500, 'PDF_ERROR', 'Failed to generate ticket PDF.');
  }
  const safeName = ticket.ticketNumber.replace(/[^A-Z0-9-]/gi, '');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="ApexTransit-${safeName}.pdf"`);
  res.setHeader('Content-Length', pdfBuffer.length);
  res.send(pdfBuffer);
}));

module.exports = router;
