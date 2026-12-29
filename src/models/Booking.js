'use strict';

const mongoose = require('mongoose');
const { GHANA_MOBILE_REGEX } = require('../utils/phone');

const emergencyContactSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      maxlength: 100,
      default: '',
    },
    phone: {
      type: String,
      trim: true,
      maxlength: 25,
      default: '',
    },
    relationship: {
      type: String,
      trim: true,
      maxlength: 40,
      default: '',
    },
  },
  { _id: false }
);

const BOOKING_STATUSES = [
  'pending_payment',
  'reserved',
  'paid',
  'expired',
  'cancelled',
  'refund_pending',
  'refunded',
  'moved',
];

const bookingSchema = new mongoose.Schema(
  {
    bookingRef: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    tripId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Trip',
      required: true,
    },
    routeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Route',
      required: true,
    },
    pickupStopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Stop',
      required: true,
    },
    dropoffStopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Stop',
      required: true,
    },
    contactName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },
    phoneE164: {
      type: String,
      required: true,
      match: GHANA_MOBILE_REGEX,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 160,
      default: '',
    },
    emergencyContact: {
      type: emergencyContactSchema,
      default: null,
    },
    seatCount: {
      type: Number,
      required: true,
      min: 1,
      max: 20,
      validate: {
        validator: Number.isInteger,
        message: 'seatCount must be an integer',
      },
    },
    unitFarePesewas: {
      type: Number,
      required: true,
      min: 100,
      validate: {
        validator: Number.isInteger,
        message: 'unitFarePesewas must be an integer',
      },
    },
    totalAmountPesewas: {
      type: Number,
      required: true,
      min: 100,
      validate: {
        validator: Number.isInteger,
        message: 'totalAmountPesewas must be an integer',
      },
    },
    bookingType: {
      type: String,
      enum: ['pay_now', 'reservation'],
      required: true,
    },
    status: {
      type: String,
      enum: BOOKING_STATUSES,
      required: true,
      default: 'pending_payment',
    },
    holdExpiresAt: {
      type: Date,
      required: true,
    },
    expiring3hNotifiedAt: {
      type: Date,
      default: null,
    },
    expiredNotifiedAt: {
      type: Date,
      default: null,
    },
    seatSelectTokenHash: {
      type: String,
      default: null,
    },
    accessTokenHash: {
      type: String,
      required: true,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    movedToTripId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Trip',
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    cancelReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },
  },
  { timestamps: true }
);

bookingSchema.pre('validate', function checkTotals(next) {
  if (
    Number.isInteger(this.seatCount) &&
    Number.isInteger(this.unitFarePesewas) &&
    this.totalAmountPesewas !== this.seatCount * this.unitFarePesewas
  ) {
    return next(new Error('totalAmountPesewas must equal seatCount * unitFarePesewas'));
  }
  const ec = this.emergencyContact;
  if (ec && (ec.name || ec.phone || ec.relationship) && (!ec.name || !ec.phone)) {
    return next(new Error('Emergency contact requires both name and phone number.'));
  }
  return next();
});

// Rule: One active reservation per phone number per trip
bookingSchema.index(
  { tripId: 1, phoneE164: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'reserved' },
    name: 'uniq_active_reservation_per_phone_trip',
  }
);

// Expiry sweeper index
bookingSchema.index({ status: 1, holdExpiresAt: 1 });

// Passenger lookup index
bookingSchema.index({ phoneE164: 1, createdAt: -1 });

// Secure link lookups (unique when set)
bookingSchema.index(
  { seatSelectTokenHash: 1 },
  {
    unique: true,
    partialFilterExpression: { seatSelectTokenHash: { $type: 'string' } },
    name: 'uniq_seat_select_token_hash',
  }
);
bookingSchema.index({ accessTokenHash: 1 }, { unique: true });

// Trip reporting index
bookingSchema.index({ tripId: 1, status: 1 });

module.exports = mongoose.model('Booking', bookingSchema);
module.exports.BOOKING_STATUSES = BOOKING_STATUSES;
