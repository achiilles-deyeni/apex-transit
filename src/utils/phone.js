'use strict';

const GHANA_MOBILE_REGEX = /^\+233(20|23|24|25|26|27|28|50|53|54|55|56|57|59)\d{7}$/;

/**
 * Normalize a Ghanaian phone number to E.164 (+233XXXXXXXXX).
 * Accepts local (0596011955), international without plus (233596011955), or +233596011955.
 * Returns null if invalid.
 */
function normalizeGhanaPhone(input) {
  if (typeof input !== 'string') return null;
  const cleaned = input.replace(/[\s\-()]/g, '').trim();
  if (!cleaned) return null;

  let candidate = cleaned;
  if (/^0\d{9}$/.test(cleaned)) {
    candidate = `+233${cleaned.slice(1)}`;
  } else if (/^233\d{9}$/.test(cleaned)) {
    candidate = `+${cleaned}`;
  } else if (/^\+233\d{9}$/.test(cleaned)) {
    candidate = cleaned;
  } else {
    return null;
  }

  return GHANA_MOBILE_REGEX.test(candidate) ? candidate : null;
}

function isValidGhanaPhone(input) {
  return normalizeGhanaPhone(input) !== null;
}

/**
 * Format +233596011955 -> 0596011955
 */
function toLocalGhanaPhone(e164) {
  if (typeof e164 !== 'string') return '';
  if (e164.startsWith('+233') && e164.length === 13) {
    return `0${e164.slice(4)}`;
  }
  return e164;
}

/**
 * Mask phone number for safe logging: +233596011955 -> +233****1955
 */
function maskPhone(e164) {
  if (typeof e164 !== 'string' || e164.length < 7) return '***';
  return `${e164.slice(0, 4)}****${e164.slice(-4)}`;
}

module.exports = {
  GHANA_MOBILE_REGEX,
  normalizeGhanaPhone,
  isValidGhanaPhone,
  toLocalGhanaPhone,
  maskPhone,
};
