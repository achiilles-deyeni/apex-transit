'use strict';

const mongoose = require('mongoose');

const supportContactSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 60,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      maxlength: 20,
    },
    order: {
      type: Number,
      default: 0,
    },
  },
  { _id: false }
);

const settingSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'global',
    },
    checkoutHoldMinutes: {
      type: Number,
      default: 15,
      min: 5,
      max: 120,
    },
    reservationHours: {
      type: Number,
      default: 24,
      min: 1,
      max: 72,
    },
    defaultSeatCutoffMinutes: {
      type: Number,
      default: 120,
      min: 0,
      max: 1440,
    },
    defaultBookingCloseMinutes: {
      type: Number,
      default: 30,
      min: 0,
      max: 1440,
    },
    maxSeatsPerBooking: {
      type: Number,
      default: 6,
      min: 1,
      max: 20,
    },
    senderId: {
      type: String,
      default: 'ApexTransit',
      trim: true,
      maxlength: 11,
    },
    freePerksText: {
      type: String,
      default: 'Enjoy free luggage and snacks on every trip.',
      trim: true,
      maxlength: 200,
    },
    supportContacts: {
      type: [supportContactSchema],
      default: [],
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Setting', settingSchema);
