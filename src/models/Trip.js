'use strict';

const mongoose = require('mongoose');

const tripSchema = new mongoose.Schema(
  {
    routeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Route',
      required: true,
    },
    busId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Bus',
      required: true,
    },
    departureDate: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    departureTime: {
      type: String,
      required: true,
      match: /^\d{2}:\d{2}$/,
    },
    departureAt: {
      type: Date,
      required: true,
    },
    bookingClosesAt: {
      type: Date,
      required: true,
    },
    seatSelectionCutoffAt: {
      type: Date,
      required: true,
    },
    farePesewas: {
      type: Number,
      required: true,
      min: 100,
      validate: {
        validator: Number.isInteger,
        message: 'farePesewas must be an integer',
      },
    },
    capacity: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: 'capacity must be an integer',
      },
    },
    heldCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: 'heldCount must be an integer',
      },
    },
    bookedCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: 'bookedCount must be an integer',
      },
    },
    status: {
      type: String,
      enum: ['scheduled', 'departed', 'cancelled'],
      default: 'scheduled',
    },
    delayNote: {
      type: String,
      trim: true,
      maxlength: 240,
      default: '',
    },
    reminder24hSentAt: {
      type: Date,
      default: null,
    },
    reminder2hSentAt: {
      type: Date,
      default: null,
    },
    autoSeatsAssignedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

tripSchema.virtual('remainingPlaces').get(function getRemainingPlaces() {
  return Math.max(0, this.capacity - this.heldCount - this.bookedCount);
});

tripSchema.set('toJSON', { virtuals: true });
tripSchema.set('toObject', { virtuals: true });

tripSchema.index({ routeId: 1, departureDate: 1, status: 1 });
tripSchema.index({ status: 1, departureAt: 1 });
tripSchema.index({ status: 1, seatSelectionCutoffAt: 1 });

module.exports = mongoose.model('Trip', tripSchema);
