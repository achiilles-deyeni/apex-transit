'use strict';

const mongoose = require('mongoose');

const routeStopSchema = new mongoose.Schema(
  {
    stopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Stop',
      required: true,
    },
    order: {
      type: Number,
      required: true,
      min: 0,
    },
    canPickup: {
      type: Boolean,
      default: true,
    },
    canDropoff: {
      type: Boolean,
      default: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { _id: false }
);

const routeSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      match: /^[A-Z0-9-]+$/,
    },
    origin: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    destination: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    stops: {
      type: [routeStopSchema],
      default: [],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

routeSchema.pre('validate', function validateStops(next) {
  const seenStops = new Set();
  const seenOrders = new Set();

  for (const entry of this.stops || []) {
    const sid = String(entry.stopId);
    if (seenStops.has(sid)) {
      return next(new Error(`Duplicate stop in route: ${sid}`));
    }
    if (seenOrders.has(entry.order)) {
      return next(new Error(`Duplicate stop order in route: ${entry.order}`));
    }
    seenStops.add(sid);
    seenOrders.add(entry.order);
  }
  return next();
});

routeSchema.index({ isActive: 1, name: 1 });

module.exports = mongoose.model('Route', routeSchema);
