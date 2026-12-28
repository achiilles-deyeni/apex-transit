'use strict';

const mongoose = require('mongoose');

const SMS_TYPES = [
  'otp_verification',
  'reservation_created',
  'reservation_expiring_3h',
  'reservation_expired',
  'payment_confirmed',
  'ticket_issued',
  'trip_reminder_24h',
  'trip_reminder_2h',
  'schedule_change_or_cancellation',
  'late_payment_refund',
  'admin_bulk',
];

const smsLogSchema = new mongoose.Schema(
  {
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    type: {
      type: String,
      enum: SMS_TYPES,
      required: true,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      default: null,
    },
    tripId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Trip',
      default: null,
    },
    recipientE164: {
      type: String,
      required: true,
      trim: true,
    },
    senderId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 11,
    },
    body: {
      type: String,
      required: true,
      maxlength: 1000,
    },
    provider: {
      type: String,
      enum: ['dev', 'arkesel', 'hubtel', 'mnotify'],
      required: true,
    },
    providerMessageId: {
      type: String,
      default: null,
    },
    status: {
      type: String,
      enum: ['queued', 'sent', 'failed', 'simulated'],
      default: 'queued',
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 4,
      min: 1,
    },
    nextRetryAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: '',
      maxlength: 500,
    },
    sentAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

smsLogSchema.index({ status: 1, nextRetryAt: 1 });
smsLogSchema.index({ createdAt: -1 });
smsLogSchema.index({ bookingId: 1 });
smsLogSchema.index({ tripId: 1, type: 1 });

module.exports = mongoose.model('SmsLog', smsLogSchema);
module.exports.SMS_TYPES = SMS_TYPES;
