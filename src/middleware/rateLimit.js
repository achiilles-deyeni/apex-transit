'use strict';

const rateLimit = require('express-rate-limit');
const { env } = require('../config/env');

function makeLimiter({ windowMs, max, code, message, keyGenerator }) {
  return rateLimit({
    windowMs,
    max: env.NODE_ENV === 'test' ? Math.max(max, 500) : max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator,
    handler: (_req, res) => {
      res.status(429).json({
        error: { code, message },
      });
    },
  });
}

const otpRequestLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  code: 'RATE_LIMITED_OTP',
  message: 'Too many verification code requests. Please wait a few minutes and try again.',
});

const otpVerifyLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  code: 'RATE_LIMITED_OTP_VERIFY',
  message: 'Too many verification attempts. Please wait a few minutes.',
});

const bookingLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  code: 'RATE_LIMITED_BOOKING',
  message: 'Too many booking attempts. Please slow down and try again.',
});

const paymentLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  code: 'RATE_LIMITED_PAYMENT',
  message: 'Too many payment requests. Please wait a moment and try again.',
});

const loginLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  code: 'RATE_LIMITED_LOGIN',
  message: 'Too many login attempts. Please wait 15 minutes and try again.',
});

const generalApiLimiter = makeLimiter({
  windowMs: 60 * 1000,
  max: 120,
  code: 'RATE_LIMITED',
  message: 'Too many requests. Please slow down.',
});

module.exports = {
  otpRequestLimiter,
  otpVerifyLimiter,
  bookingLimiter,
  paymentLimiter,
  loginLimiter,
  generalApiLimiter,
};
