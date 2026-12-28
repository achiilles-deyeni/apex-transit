'use strict';

const mongoose = require('mongoose');

const ticketSchema = new mongoose.Schema(
  {
    ticketNumber: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      match: /^APX-\d{8}-\d{3,}$/,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      required: true,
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
    passengerName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },
    phoneE164: {
      type: String,
      required: true,
    },
    seatLabel: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 10,
      default: null,
    },
    seatAssignedBy: {
      type: String,
      enum: ['passenger', 'auto', 'admin', null],
      default: null,
    },
    seatAssignedAt: {
      type: Date,
      default: null,
    },
    amountPesewas: {
      type: Number,
      required: true,
      min: 100,
      validate: {
        validator: Number.isInteger,
        message: 'amountPesewas must be an integer',
      },
    },
    status: {
      type: String,
      enum: ['active', 'cancelled', 'refunded', 'moved'],
      default: 'active',
    },
    viewTokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    qrTokenVersion: {
      type: Number,
      default: 1,
      min: 1,
    },
    checkedInAt: {
      type: Date,
      default: null,
    },
    checkedInBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
      default: null,
    },
  },
  { timestamps: true }
);

// Rule: A booked seat cannot be selected or booked again on the same trip
ticketSchema.index(
  { tripId: 1, seatLabel: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: 'active',
      seatLabel: { $type: 'string' },
    },
    name: 'uniq_active_seat_per_trip',
  }
);

ticketSchema.index({ bookingId: 1 });
ticketSchema.index({ tripId: 1, status: 1, pickupStopId: 1 });
ticketSchema.index({ phoneE164: 1, createdAt: -1 });

module.exports = mongoose.model('Ticket', ticketSchema);
