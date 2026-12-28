'use strict';

const crypto = require('crypto');

function generateOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function generateBookingRef() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = 'BKG-';
  for (let i = 0; i < 8; i += 1) {
    out += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return out;
}

function generatePaymentRef() {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `APX-PAY-${ts}-${rand}`;
}

function generateNumericOtp(digits = 6) {
  const max = 10 ** digits;
  return String(crypto.randomInt(0, max)).padStart(digits, '0');
}

function hmacSha256Hex(value, secret) {
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

function hmacSha512Hex(rawBufferOrString, secret) {
  return crypto.createHmac('sha512', secret).update(rawBufferOrString).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!/^[0-9a-fA-F]+$/.test(a) || !/^[0-9a-fA-F]+$/.test(b)) return false;
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Sign a compact QR token containing NO personal data.
 * Format: <base64url(JSON)>.<base64url(HMAC-SHA256)>
 */
function signQrPayload({ ticketId, ticketNumber, version = 1 }, secret) {
  const payload = JSON.stringify({
    tid: String(ticketId),
    num: String(ticketNumber),
    v: Number(version),
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyQrPayload(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!safeEqualString(expectedSig, providedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || !parsed.tid || !parsed.num || typeof parsed.v !== 'number') {
      return null;
    }
    return {
      ticketId: String(parsed.tid),
      ticketNumber: String(parsed.num),
      version: parsed.v,
    };
  } catch {
    return null;
  }
}

module.exports = {
  generateOpaqueToken,
  generateBookingRef,
  generatePaymentRef,
  generateNumericOtp,
  hmacSha256Hex,
  hmacSha512Hex,
  safeEqualHex,
  safeEqualString,
  signQrPayload,
  verifyQrPayload,
};
