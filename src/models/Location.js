'use strict';

const mongoose = require('mongoose');

/**
 * Admin-managed travel locations used to populate the homepage
 * "From" and "Destination" dropdowns.
 */
const locationSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: /^[a-z0-9-]+$/,
    },
    order: {
      type: Number,
      default: 0,
      min: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

locationSchema.index({ isActive: 1, order: 1, name: 1 });

module.exports = mongoose.model('Location', locationSchema);
