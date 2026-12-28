'use strict';

const mongoose = require('mongoose');

const PAYMENT_STATUSES = [
  'initialized',
  'succeeded',
  'failed',
  'amount_mismatch',
  'late_overbooked_refund_needed',
  'refunded',
  'manual_paid',
];

const paymentSchema = new mongoose.Schema(
  {
    reference: {
      type: String,
      required: true,
      unique: true,
      trim: true,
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
    provider: {
      type: String,
      enum: ['paystack', 'manual_owner'],
      required: true,
      default: 'paystack',
    },
    expectedAmountPesewas: {
      type: Number,
      required: true,
      min: 100,
      validate: {
        validator: Number.isInteger,
        message: 'expectedAmountPesewas must be an integer',
      },
    },
    paidAmountPesewas: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || Number.isInteger(v),
        message: 'paidAmountPesewas must be an integer or null',
      },
    },
    currency: {
      type: String,
      default: 'GHS',
      uppercase: true,
      trim: true,
    },
    paidCurrency: {
      type: String,
      default: null,
      uppercase: true,
      trim: true,
    },
    channel: {
      type: String,
      default: null,
      trim: true,
    },
    status: {
      type: String,
      enum: PAYMENT_STATUSES,
      default: 'initialized',
    },
    paystackTransactionId: {
      type: String,
      default: null,
    },
    paystackAccessCode: {
      type: String,
      default: null,
    },
    authorizationUrl: {
      type: String,
      default: null,
    },
    webhookEventKey: {
      type: String,
      default: null,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    manualReason: {
      type: String,
      trim: true,
      maxlength: 400,
      default: '',
    },
    approvedByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
      default: null,
    },
    needsAttention: {
      type: Boolean,
      default: false,
    },
    attentionReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },
    attentionResolvedAt: {
      type: Date,
      default: null,
    },
    attentionResolvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
      default: null,
    },
    attentionNote: {
      type: String,
      trim: true,
      maxlength: 400,
      default: '',
    },
    rawSummary: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true }
);

paymentSchema.index({ bookingId: 1, createdAt: -1 });
paymentSchema.index({ needsAttention: 1, attentionResolvedAt: 1 });
paymentSchema.index({ status: 1, paidAt: -1 });

module.exports = mongoose.model('Payment', paymentSchema);
module.exports.PAYMENT_STATUSES = PAYMENT_STATUSES;
