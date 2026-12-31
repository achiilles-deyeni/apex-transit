'use strict';

const { env } = require('../config/env');
const { OtpChallenge } = require('../models');
const { AppError } = require('../middleware/errors');
const {
  generateNumericOtp,
  generateOpaqueToken,
  hmacSha256Hex,
  safeEqualHex,
} = require('../utils/crypto');
const { normalizeGhanaPhone } = require('../utils/phone');
const { sendSms } = require('./sms/sms.service');

const OTP_EXPIRY_MINUTES = 10;
const OTP_RESEND_COOLDOWN_SECONDS = 45;
const VERIFIED_SESSION_MINUTES = 30;
const OTP_MAX_ATTEMPTS = 5;

function hashOtp(phoneE164, purpose, code) {
  return hmacSha256Hex(`${phoneE164}:${purpose}:${code}`, env.OTP_HASH_SECRET);
}

function hashVerifiedToken(token) {
  return hmacSha256Hex(token, env.TOKEN_HASH_SECRET);
}

async function requestOtp({ phone, purpose }) {
  const phoneE164 = normalizeGhanaPhone(phone);
  if (!phoneE164) {
    throw new AppError(400, 'INVALID_PHONE', 'Please enter a valid Ghana phone number (e.g. 0596011955).');
  }

  const now = new Date();
  const recent = await OtpChallenge.findOne({
    phoneE164,
    purpose,
    consumedAt: null,
    createdAt: { $gt: new Date(now.getTime() - OTP_RESEND_COOLDOWN_SECONDS * 1000) },
  }).sort({ createdAt: -1 });

  if (recent && env.NODE_ENV !== 'test') {
    const waitSec = Math.ceil(
      (recent.createdAt.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000 - now.getTime()) / 1000
    );
    throw new AppError(
      429,
      'OTP_COOLDOWN',
      `Please wait ${waitSec} seconds before requesting another verification code.`
    );
  }

  const code = generateNumericOtp(6);
  const codeHash = hashOtp(phoneE164, purpose, code);
  const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);

  const challenge = await OtpChallenge.create({
    phoneE164,
    purpose,
    codeHash,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    expiresAt,
  });

  const message = `Your Apex Transit verification code is ${code}. It expires in ${OTP_EXPIRY_MINUTES} minutes. Do not share this code.`;
  const storedBody =
    env.NODE_ENV === 'production'
      ? `Your Apex Transit verification code is [REDACTED]. It expires in ${OTP_EXPIRY_MINUTES} minutes.`
      : message;

  const delivery = await sendSms({
    idempotencyKey: `otp:${challenge._id}`,
    type: 'otp_verification',
    to: phoneE164,
    message,
    storedBody,
    maxAttempts: 1,
  });

  if (delivery.error) {
    console.error(`OTP SMS delivery failed for ${phoneE164}:`, delivery.error.message);
    throw new AppError(
      502,
      'SMS_DELIVERY_FAILED',
      'We could not send the verification code by SMS. Please try again later or contact support.'
    );
  }

  return {
    phoneE164,
    expiresAt,
    cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    // Expose devOtp ONLY outside production and ONLY in dev SMS mode for easy manual testing
    ...(env.NODE_ENV !== 'production' && env.SMS_MODE === 'dev' ? { devOtp: code } : {}),
  };
}

async function verifyOtp({ phone, purpose, code }) {
  const phoneE164 = normalizeGhanaPhone(phone);
  if (!phoneE164) {
    throw new AppError(400, 'INVALID_PHONE', 'Invalid Ghana phone number.');
  }

  const now = new Date();
  const challenge = await OtpChallenge.findOne({
    phoneE164,
    purpose,
    consumedAt: null,
    expiresAt: { $gt: now },
  }).sort({ createdAt: -1 });

  if (!challenge) {
    throw new AppError(400, 'OTP_NOT_FOUND', 'Verification code expired or not found. Please request a new code.');
  }

  if (challenge.attempts >= challenge.maxAttempts) {
    throw new AppError(429, 'OTP_MAX_ATTEMPTS', 'Too many wrong attempts. Please request a new verification code.');
  }

  const updated = await OtpChallenge.findOneAndUpdate(
    { _id: challenge._id, consumedAt: null, attempts: { $lt: challenge.maxAttempts } },
    { $inc: { attempts: 1 } },
    { new: true }
  );

  if (!updated) {
    throw new AppError(400, 'OTP_EXPIRED', 'Verification code is no longer valid. Request a new code.');
  }

  const providedHash = hashOtp(phoneE164, purpose, String(code).trim());
  if (!safeEqualHex(updated.codeHash, providedHash)) {
    const remaining = Math.max(0, updated.maxAttempts - updated.attempts);
    throw new AppError(
      400,
      'OTP_INVALID',
      remaining > 0
        ? `Incorrect code. ${remaining} attempt(s) remaining.`
        : 'Incorrect code. Please request a new verification code.'
    );
  }

  const verifiedToken = generateOpaqueToken(32);
  const verifiedSessionExpiresAt = new Date(now.getTime() + VERIFIED_SESSION_MINUTES * 60 * 1000);

  updated.consumedAt = now;
  updated.verifiedSessionTokenHash = hashVerifiedToken(verifiedToken);
  updated.verifiedSessionExpiresAt = verifiedSessionExpiresAt;
  await updated.save();

  return {
    phoneE164,
    purpose,
    verifiedToken,
    verifiedSessionExpiresAt,
  };
}

async function getVerifiedPhoneFromToken(rawToken, purpose) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashVerifiedToken(rawToken);
  const doc = await OtpChallenge.findOne({
    verifiedSessionTokenHash: tokenHash,
    purpose,
    verifiedSessionExpiresAt: { $gt: new Date() },
  }).lean();
  return doc ? doc.phoneE164 : null;
}

module.exports = {
  OTP_EXPIRY_MINUTES,
  VERIFIED_SESSION_MINUTES,
  requestOtp,
  verifyOtp,
  getVerifiedPhoneFromToken,
};
