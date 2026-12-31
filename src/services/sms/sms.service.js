'use strict';

const { env } = require('../../config/env');
const { SmsLog, Setting } = require('../../models');
const { DevSmsProvider } = require('./dev.provider');
const { ArkeselSmsProvider } = require('./arkesel.provider');

let activeProvider = null;

function getSmsProvider() {
  if (activeProvider) return activeProvider;
  if (env.SMS_MODE === 'arkesel') {
    if (!env.ARKESEL_API_KEY) {
      throw new Error('SMS_MODE=arkesel requires ARKESEL_API_KEY (refusing to fall back to simulated SMS)');
    }
    if (env.NODE_ENV === 'production' && env.ARKESEL_SANDBOX) {
      console.warn('WARNING: ARKESEL_SANDBOX=true in production; SMS messages are simulated and will not be delivered.');
    }
    activeProvider = new ArkeselSmsProvider({
      apiKey: env.ARKESEL_API_KEY,
      sandbox: env.ARKESEL_SANDBOX,
    });
  } else {
    activeProvider = new DevSmsProvider();
  }
  return activeProvider;
}

function setSmsProvider(provider) {
  activeProvider = provider;
}

async function resolveSenderId() {
  try {
    const settings = await Setting.findOne({ key: 'global' }).lean();
    if (settings && settings.senderId) {
      return String(settings.senderId).slice(0, 11);
    }
  } catch {
    // Fallback to env sender ID
  }
  return env.SMS_SENDER_ID.slice(0, 11);
}

/**
 * Compute exponential backoff delay for SMS retries (in ms).
 */
function retryDelayMs(attempts) {
  const minutes = Math.min(60, 2 ** Math.max(0, attempts - 1));
  return minutes * 60 * 1000;
}

/**
 * Send an SMS idempotently and record it in SmsLog.
 * Duplicate idempotencyKey returns existing log without sending again.
 * For OTP messages in production, `storedBody` hides the plaintext code.
 */
async function sendSms({
  idempotencyKey,
  type,
  to,
  message,
  storedBody = null,
  bookingId = null,
  tripId = null,
  maxAttempts = 4,
}) {
  const provider = getSmsProvider();
  const senderId = await resolveSenderId();
  const bodyToStore = storedBody !== null ? storedBody : message;

  let logDoc;
  try {
    logDoc = await SmsLog.create({
      idempotencyKey,
      type,
      bookingId,
      tripId,
      recipientE164: to,
      senderId,
      body: bodyToStore,
      provider: provider.name,
      status: 'queued',
      attempts: 0,
      maxAttempts,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      const existing = await SmsLog.findOne({ idempotencyKey });
      return { duplicate: true, log: existing };
    }
    throw err;
  }

  return attemptDelivery(logDoc, message, provider);
}

async function attemptDelivery(logDoc, messageOverride = null, provider = getSmsProvider()) {
  const textToSend = messageOverride !== null ? messageOverride : logDoc.body;
  const attempts = logDoc.attempts + 1;

  try {
    const result = await provider.send({
      to: logDoc.recipientE164,
      sender: logDoc.senderId,
      message: textToSend,
    });

    logDoc.status = result.status || 'sent';
    logDoc.provider = provider.name;
    logDoc.providerMessageId = result.messageId || null;
    logDoc.attempts = attempts;
    logDoc.sentAt = new Date();
    logDoc.nextRetryAt = null;
    logDoc.lastError = '';
    await logDoc.save();
    return { duplicate: false, log: logDoc };
  } catch (err) {
    logDoc.status = 'failed';
    logDoc.attempts = attempts;
    logDoc.lastError = String(err.message || err).slice(0, 500);
    // Do not retry OTP messages if their body was redacted
    const canRetry =
      logDoc.type !== 'otp_verification' && attempts < logDoc.maxAttempts;
    logDoc.nextRetryAt = canRetry
      ? new Date(Date.now() + retryDelayMs(attempts))
      : null;
    await logDoc.save();
    return { duplicate: false, log: logDoc, error: err };
  }
}

async function retryFailedSms({ limit = 25, now = new Date() } = {}) {
  const pending = await SmsLog.find({
    status: 'failed',
    type: { $ne: 'otp_verification' },
    nextRetryAt: { $lte: now, $ne: null },
    $expr: { $lt: ['$attempts', '$maxAttempts'] },
  })
    .sort({ nextRetryAt: 1 })
    .limit(limit);

  let retried = 0;
  let succeeded = 0;
  for (const doc of pending) {
    retried += 1;
    const outcome = await attemptDelivery(doc);
    if (!outcome.error) succeeded += 1;
  }
  return { retried, succeeded };
}

module.exports = {
  getSmsProvider,
  setSmsProvider,
  sendSms,
  attemptDelivery,
  retryFailedSms,
};
