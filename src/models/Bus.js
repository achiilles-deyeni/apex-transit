'use strict';

const mongoose = require('mongoose');
const { buildBusLayout } = require('../utils/busLayout');

const seatCellSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 10,
      default: '',
    },
    row: {
      type: Number,
      required: true,
      min: 0,
    },
    col: {
      type: Number,
      required: true,
      min: 0,
    },
    type: {
      type: String,
      enum: ['seat', 'aisle', 'driver', 'door', 'blocked', 'empty'],
      required: true,
      default: 'seat',
    },
  },
  { _id: false }
);

const gpsSchema = new mongoose.Schema(
  {
    lat: {
      type: Number,
      required: true,
      min: -90,
      max: 90,
    },
    lng: {
      type: Number,
      required: true,
      min: -180,
      max: 180,
    },
    updatedAt: {
      type: Date,
      default: Date.now,
    },
    updatedBy: {
      type: String,
      default: 'admin',
    },
  },
  { _id: false }
);

const isInt = (v) => Number.isInteger(v);

/**
 * A single shared bus configuration serving all routes.
 * Capacity = busCount * seatsPerBus, and its available seats are shared
 * across every trip/route (heldCount + bookedCount can never exceed capacity).
 */
const busSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
      default: 'Apex Transit Bus',
    },
    plateNumber: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 30,
      default: '',
    },
    busCount: {
      type: Number,
      required: true,
      min: 1,
      max: 20,
      default: 1,
      validate: { validator: isInt, message: 'busCount must be an integer' },
    },
    seatsPerBus: {
      type: Number,
      required: true,
      min: 1,
      max: 60,
      default: 45,
      validate: { validator: isInt, message: 'seatsPerBus must be an integer' },
    },
    layoutRows: {
      type: Number,
      required: true,
      min: 1,
      max: 30,
    },
    layoutCols: {
      type: Number,
      required: true,
      min: 1,
      max: 8,
    },
    seats: {
      type: [seatCellSchema],
      default: [],
    },
    capacity: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: isInt, message: 'capacity must be an integer' },
    },
    heldCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: isInt, message: 'heldCount must be an integer' },
    },
    bookedCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: isInt, message: 'bookedCount must be an integer' },
    },
    gps: {
      type: gpsSchema,
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

busSchema.pre('validate', function validateBus(next) {
  const expectedCapacity = this.busCount * this.seatsPerBus;
  this.capacity = expectedCapacity;

  if (!this.seats || this.seats.length === 0) {
    const layout = buildBusLayout(expectedCapacity);
    this.layoutRows = layout.layoutRows;
    this.layoutCols = layout.layoutCols;
    this.seats = layout.seats;
  }

  const seenLabels = new Set();
  const seenCoords = new Set();
  let seatCount = 0;

  for (const cell of this.seats || []) {
    if (cell.row >= this.layoutRows || cell.col >= this.layoutCols) {
      return next(
        new Error(`Cell (${cell.row},${cell.col}) is outside layout bounds (${this.layoutRows}x${this.layoutCols})`)
      );
    }
    const coordKey = `${cell.row}:${cell.col}`;
    if (seenCoords.has(coordKey)) {
      return next(new Error(`Duplicate cell coordinates: (${cell.row},${cell.col})`));
    }
    seenCoords.add(coordKey);

    if (cell.type === 'seat') {
      if (!cell.label) {
        return next(new Error(`Seat cell at (${cell.row},${cell.col}) requires a label`));
      }
      const norm = cell.label.toUpperCase();
      if (seenLabels.has(norm)) {
        return next(new Error(`Duplicate seat label on bus: ${norm}`));
      }
      seenLabels.add(norm);
      cell.label = norm;
      seatCount += 1;
    }
  }

  if (seatCount !== expectedCapacity) {
    return next(
      new Error(`Bus layout must contain exactly ${expectedCapacity} selectable seats (got ${seatCount})`)
    );
  }
  if (this.heldCount + this.bookedCount > expectedCapacity) {
    return next(new Error('Bus capacity cannot be lower than already held and booked seats'));
  }
  return next();
});

busSchema.virtual('remainingSeats').get(function getRemainingSeats() {
  return Math.max(0, this.capacity - this.heldCount - this.bookedCount);
});

busSchema.set('toJSON', { virtuals: true });
busSchema.set('toObject', { virtuals: true });

busSchema.index({ isActive: 1, name: 1 });

module.exports = mongoose.model('Bus', busSchema);
