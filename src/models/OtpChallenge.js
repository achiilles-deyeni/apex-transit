'use strict';

const mongoose = require('mongoose');
const { GHANA_MOBILE_REGEX } = require('../utils/phone');

const otpChallengeSchema = new mongoose.Schema(
  {
    phoneE164: {
      type: String,
      required: true,
      match: GHANA_MOBILE_REGEX,
    },
    purpose: {
      type: String,
      enum: ['booking', 'lookup'],
      required: true,
    },
    codeHash: {
      type: String,
      required: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    consumedAt: {
      type: Date,
      default: null,
    },
    verifiedSessionTokenHash: {
      type: String,
      default: null,
    },
    verifiedSessionExpiresAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

otpChallengeSchema.index({ phoneE164: 1, purpose: 1, expiresAt: -1 });
otpChallengeSchema.index(
  { verifiedSessionTokenHash: 1 },
  {
    sparse: true,
    name: 'idx_otp_verified_session_token',
  }
);

module.exports = mongoose.model('OtpChallenge', otpChallengeSchema);
