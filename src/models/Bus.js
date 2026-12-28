'use strict';

const mongoose = require('mongoose');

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

const busSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    plateNumber: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 30,
      default: '',
    },
    layoutRows: {
      type: Number,
      required: true,
      min: 1,
      max: 25,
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
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

busSchema.pre('validate', function validateLayout(next) {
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

  this.capacity = seatCount;
  if (seatCount < 1) {
    return next(new Error('Bus layout must contain at least 1 selectable seat'));
  }
  return next();
});

busSchema.index({ isActive: 1, name: 1 });

module.exports = mongoose.model('Bus', busSchema);
