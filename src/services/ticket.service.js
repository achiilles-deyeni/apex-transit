'use strict';

const path = require('path');
const fs = require('fs');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { env } = require('../config/env');
const { Ticket, Booking, Trip, Route, Stop } = require('../models');
const { AppError } = require('../middleware/errors');
const { hmacSha256Hex, signQrPayload } = require('../utils/crypto');
const {
  formatAccraDate,
  formatAccraTime,
  formatPesewas,
  formatPesewasAscii,
} = require('../utils/time');

const FONT_REGULAR = path.join(__dirname, '..', 'assets', 'fonts', 'NotoSans-Regular.ttf');
const FONT_BOLD = path.join(__dirname, '..', 'assets', 'fonts', 'NotoSans-Bold.ttf');

function hasEmbeddedCediFonts() {
  return fs.existsSync(FONT_REGULAR) && fs.existsSync(FONT_BOLD);
}

async function getTicketDataByViewToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    throw new AppError(404, 'TICKET_NOT_FOUND', 'Ticket link is invalid.');
  }
  const viewTokenHash = hmacSha256Hex(rawToken.trim(), env.TOKEN_HASH_SECRET);
  const ticket = await Ticket.findOne({ viewTokenHash }).lean();
  if (!ticket) {
    throw new AppError(404, 'TICKET_NOT_FOUND', 'Ticket not found.');
  }
  return buildTicketPayload(ticket);
}

async function buildTicketPayload(ticket) {
  const [booking, trip, route, pickup, dropoff] = await Promise.all([
    Booking.findById(ticket.bookingId).lean(),
    Trip.findById(ticket.tripId).lean(),
    Route.findById(ticket.routeId).lean(),
    Stop.findById(ticket.pickupStopId).lean(),
    Stop.findById(ticket.dropoffStopId).lean(),
  ]);

  if (!booking || !trip || !route) {
    throw new AppError(404, 'TICKET_INCOMPLETE', 'Ticket trip information is unavailable.');
  }

  // Signed QR token contains ZERO personal data (only ticketId, ticketNumber, version)
  const qrToken = signQrPayload(
    {
      ticketId: ticket._id,
      ticketNumber: ticket.ticketNumber,
      version: ticket.qrTokenVersion || 1,
    },
    env.QR_SIGNING_SECRET
  );

  const qrDataUrl = await QRCode.toDataURL(qrToken, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 320,
    color: {
      dark: '#060B5B',
      light: '#FFFFFF',
    },
  });

  const qrPngBuffer = await QRCode.toBuffer(qrToken, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 320,
    color: {
      dark: '#060B5B',
      light: '#FFFFFF',
    },
  });

  return {
    ticketId: String(ticket._id),
    ticketNumber: ticket.ticketNumber,
    bookingRef: booking.bookingRef,
    passengerName: ticket.passengerName,
    routeName: route.name,
    origin: route.origin.toUpperCase(),
    destination: route.destination.toUpperCase(),
    departureDateFormatted: formatAccraDate(trip.departureAt).toUpperCase(),
    departureTimeFormatted: formatAccraTime(trip.departureAt),
    seatLabel: ticket.seatLabel || 'UNASSIGNED',
    pickupName: pickup ? pickup.name : '',
    dropoffName: dropoff ? dropoff.name : '',
    amountPesewas: ticket.amountPesewas,
    amountFormatted: formatPesewas(ticket.amountPesewas),
    amountAscii: formatPesewasAscii(ticket.amountPesewas),
    paymentStatus: booking.status === 'paid' ? 'PAYMENT CONFIRMED' : booking.status.toUpperCase(),
    ticketStatus: ticket.status,
    checkedInAt: ticket.checkedInAt,
    qrToken,
    qrDataUrl,
    qrPngBuffer,
  };
}

/**
 * Generate an Apex Transit ticket PDF modelled on the client's layout reference,
 * styled strictly in Apex Transit deep navy (#060B5B), bright yellow (#FFD400), and white.
 * Embeds Noto Sans TTF so the Ghana cedi sign (₵) renders crisply without missing-glyph boxes.
 */
async function generateTicketPdfBuffer(ticketData) {
  return new Promise((resolve, reject) => {
    // Landscape ticket proportions matching reference layout
    const doc = new PDFDocument({
      size: [620, 410],
      margin: 0,
      info: {
        Title: `Apex Transit Ticket ${ticketData.ticketNumber}`,
        Author: 'Apex Transit',
      },
    });

    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const useNoto = hasEmbeddedCediFonts();
    if (useNoto) {
      doc.registerFont('ApexRegular', FONT_REGULAR);
      doc.registerFont('ApexBold', FONT_BOLD);
    }
    const fontRegular = useNoto ? 'ApexRegular' : 'Helvetica';
    const fontBold = useNoto ? 'ApexBold' : 'Helvetica-Bold';
    const priceText = useNoto ? ticketData.amountFormatted : ticketData.amountAscii;

    const NAVY = '#060B5B';
    const NAVY_DARK = '#04083F';
    const YELLOW = '#FFD400';
    const WHITE = '#FFFFFF';
    const MUTED = '#5F6B7A';
    const LINE = '#E2E8F0';
    const GREEN = '#146C43';

    // Outer white card canvas
    doc.rect(0, 0, 620, 410).fill('#F4F6FB');
    doc.roundedRect(14, 14, 592, 382, 14).fill(WHITE);

    // Header bar (deep navy) + clipped left yellow accent stripe
    doc.save();
    doc.roundedRect(26, 26, 568, 72, 10).clip();
    doc.rect(26, 26, 568, 72).fill(NAVY);
    doc.rect(26, 26, 9, 72).fill(YELLOW);
    doc.restore();

    doc.fillColor(WHITE).font(fontBold).fontSize(22).text('APEX', 50, 40, { lineBreak: false });
    doc.fillColor(YELLOW).font(fontBold).fontSize(22).text('TRANSIT', 50, 63, { lineBreak: false });

    doc.fillColor(WHITE).font(fontBold).fontSize(12).text('BOOKING TICKET', 390, 54, {
      width: 184,
      align: 'right',
    });

    // Yellow status strip: Ticket No + Payment Status
    doc.roundedRect(26, 110, 568, 30, 6).fill(YELLOW);
    doc
      .fillColor(NAVY_DARK)
      .font(fontBold)
      .fontSize(10.5)
      .text(`TICKET NO. ${ticketData.ticketNumber}`, 40, 118, { width: 320 });
    doc
      .fillColor(ticketData.paymentStatus === 'PAYMENT CONFIRMED' ? GREEN : NAVY_DARK)
      .font(fontBold)
      .fontSize(10.5)
      .text(ticketData.paymentStatus, 360, 118, { width: 220, align: 'right' });

    // Left column details with hairline dividers
    const lx = 40;
    const lw = 350;
    let y = 152;

    const drawField = (label, value, valueSize = 14, drawLine = true) => {
      doc.fillColor(MUTED).font(fontBold).fontSize(8.5).text(label, lx, y);
      doc.fillColor(NAVY_DARK).font(fontBold).fontSize(valueSize).text(value, lx, y + 12, { width: lw });
      y += valueSize + 20;
      if (drawLine) {
        doc.moveTo(lx, y - 5).lineTo(lx + lw, y - 5).lineWidth(0.75).strokeColor(LINE).stroke();
      }
    };

    drawField('PASSENGER NAME', ticketData.passengerName.toUpperCase(), 15);
    drawField('ROUTE', `${ticketData.origin}  TO  ${ticketData.destination}`, 14);
    drawField(
      'DEPARTURE',
      `${ticketData.departureDateFormatted}  •  ${ticketData.departureTimeFormatted} GMT`,
      12.5
    );
    drawField(
      'SEAT  /  PICKUP TO DROP-OFF',
      `SEAT ${ticketData.seatLabel}   •   ${ticketData.pickupName} to ${ticketData.dropoffName}`,
      11.5
    );
    drawField('AMOUNT PAID', priceText, 14, false);

    // Right column QR box
    const qx = 418;
    const qy = 156;
    const qs = 166;
    doc.roundedRect(qx, qy, qs, qs + 24, 10).lineWidth(2).strokeColor(YELLOW).fillAndStroke(WHITE, YELLOW);
    if (ticketData.qrPngBuffer) {
      doc.image(ticketData.qrPngBuffer, qx + 11, qy + 10, { width: qs - 22, height: qs - 22 });
    }
    doc
      .fillColor(NAVY_DARK)
      .font(fontBold)
      .fontSize(8)
      .text('SCAN TO VERIFY TICKET', qx + 6, qy + qs - 4, {
        width: qs - 12,
        align: 'center',
      });

    // Bottom footer bar
    doc.roundedRect(26, 354, 568, 28, 6).fill(NAVY);
    doc
      .fillColor(YELLOW)
      .font(fontBold)
      .fontSize(8.5)
      .text('FREE LUGGAGE & SNACKS INCLUDED  •  THANK YOU FOR CHOOSING APEX TRANSIT', 26, 363, {
        width: 568,
        align: 'center',
      });

    doc.end();
  });
}

module.exports = {
  hasEmbeddedCediFonts,
  getTicketDataByViewToken,
  buildTicketPayload,
  generateTicketPdfBuffer,
};
