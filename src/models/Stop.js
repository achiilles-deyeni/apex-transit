'use strict';

const mongoose = require('mongoose');

const stopSchema = new mongoose.Schema(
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
    landmark: {
      type: String,
      trim: true,
      maxlength: 160,
      default: '',
    },
    defaultOrder: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

stopSchema.index({ isActive: 1, defaultOrder: 1 });

module.exports = mongoose.model('Stop', stopSchema);
