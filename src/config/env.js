'use strict';

const dotenv = require('dotenv');
const { z } = require('zod');

dotenv.config();

const boolFromEnv = (defaultValue = false) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultValue;
      return ['true', '1', 'yes', 'on'].includes(String(val).trim().toLowerCase());
    });

const intFromEnv = (defaultValue, min = 0) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultValue;
      const parsed = Number.parseInt(val, 10);
      return Number.isNaN(parsed) ? defaultValue : parsed;
    })
    .pipe(z.number().int().min(min));

const baseSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: intFromEnv(3000, 1),
  APP_BASE_URL: z.string().url().default('https://apex-transit-sigma.vercel.app'),
  TRUST_PROXY: intFromEnv(0, 0),

  MONGODB_URI: z.string().default(''),

  SESSION_SECRET: z.string().default(''),
  OTP_HASH_SECRET: z.string().default(''),
  QR_SIGNING_SECRET: z.string().default(''),
  TOKEN_HASH_SECRET: z.string().default(''),

  PAYSTACK_SECRET_KEY: z.string().default(''),
  PAYSTACK_PUBLIC_KEY: z.string().default(''),
  PAYSTACK_WEBHOOK_SECRET: z.string().default(''),
  PAYSTACK_CALLBACK_URL: z.string().default('https://apex-transit-sigma.vercel.app/payment/callback'),
  PAYSTACK_FALLBACK_EMAIL_DOMAIN: z.string().default('bookings.apextransit.example'),

  SMS_MODE: z.enum(['dev', 'arkesel']).default('dev'),
  SMS_SENDER_ID: z.string().min(1).max(11).default('ApexTransit'),
  ARKESEL_API_KEY: z.string().default(''),
  ARKESEL_SANDBOX: boolFromEnv(true),

  GOOGLE_MAPS_API_KEY: z.string().default(''),

  SEED_OWNER_NAME: z.string().default('Apex Transit Owner'),
  SEED_OWNER_EMAIL: z.string().email().default('owner@apextransit.example'),
  SEED_OWNER_PASSWORD: z.string().default('ChangeMeNow!12345'),

  SCHEDULER_INTERVAL_MS: intFromEnv(45000, 1000),
  SCHEDULER_ENABLED: boolFromEnv(true),

  DEFAULT_CHECKOUT_HOLD_MINUTES: intFromEnv(15, 1),
  DEFAULT_RESERVATION_HOURS: intFromEnv(24, 1),
  DEFAULT_SEAT_CUTOFF_MINUTES: intFromEnv(120, 0),
  DEFAULT_BOOKING_CLOSE_MINUTES: intFromEnv(30, 0),
  DEFAULT_MAX_SEATS_PER_BOOKING: intFromEnv(6, 1),
});

function loadEnv(raw = process.env) {
  const parsed = baseSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;
  const isProd = data.NODE_ENV === 'production';

  if (isProd) {
    const required = [
      ['MONGODB_URI', data.MONGODB_URI, 10],
      ['SESSION_SECRET', data.SESSION_SECRET, 32],
      ['OTP_HASH_SECRET', data.OTP_HASH_SECRET, 32],
      ['QR_SIGNING_SECRET', data.QR_SIGNING_SECRET, 32],
      ['TOKEN_HASH_SECRET', data.TOKEN_HASH_SECRET, 32],
      ['PAYSTACK_SECRET_KEY', data.PAYSTACK_SECRET_KEY, 10],
    ];
    for (const [name, value, minLen] of required) {
      if (!value || value.length < minLen) {
        throw new Error(`Missing or weak required production env var: ${name} (min ${minLen} chars)`);
      }
    }
    if (data.SMS_MODE !== 'arkesel') {
      throw new Error('SMS_MODE=arkesel is required in production (dev SMS mode simulates messages and never delivers them)');
    }
    if (!data.ARKESEL_API_KEY) {
      throw new Error('ARKESEL_API_KEY is required when SMS_MODE=arkesel in production');
    }
  } else {
    if (!data.SESSION_SECRET) data.SESSION_SECRET = 'dev-session-secret-change-in-production-32bytes';
    if (!data.OTP_HASH_SECRET) data.OTP_HASH_SECRET = 'dev-otp-secret-change-in-production-32bytes';
    if (!data.QR_SIGNING_SECRET) data.QR_SIGNING_SECRET = 'dev-qr-secret-change-in-production-32bytes';
    if (!data.TOKEN_HASH_SECRET) data.TOKEN_HASH_SECRET = 'dev-token-secret-change-in-production-32bytes';
  }

  return Object.freeze(data);
}

const env = loadEnv();

module.exports = { env, loadEnv };
