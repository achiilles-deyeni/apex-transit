'use strict';

const TIMEZONE = 'Africa/Accra';

const dateLongFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE,
  day: '2-digit',
  month: 'long',
  year: 'numeric',
});

const dateShortFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const timeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE,
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

/**
 * Convert Accra local date ('YYYY-MM-DD') and time ('HH:mm') into a UTC Date.
 * Africa/Accra is UTC+0 year-round (no DST).
 */
function parseAccraDateTime(dateStr, timeStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid date format (expected YYYY-MM-DD): ${dateStr}`);
  }
  if (!/^\d{2}:\d{2}$/.test(timeStr)) {
    throw new Error(`Invalid time format (expected HH:mm): ${timeStr}`);
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error(`Out-of-range date/time: ${dateStr} ${timeStr}`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, 0, 0));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new Error(`Invalid calendar date: ${dateStr}`);
  }
  return dt;
}

/**
 * Return 'YYYY-MM-DD' in Africa/Accra for a given Date.
 */
function toAccraDateString(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Return 'YYYYMMDD' for ticket numbering (APX-YYYYMMDD-NNN).
 */
function toAccraCompactDate(date = new Date()) {
  return toAccraDateString(date).replace(/-/g, '');
}

function formatAccraDate(date) {
  return dateLongFmt.format(new Date(date));
}

function formatAccraDateShort(date) {
  return dateShortFmt.format(new Date(date));
}

function formatAccraTime(date) {
  return timeFmt.format(new Date(date)).toUpperCase();
}

function formatAccraDateTime(date) {
  return `${formatAccraDateShort(date)}, ${formatAccraTime(date)} GMT`;
}

/**
 * Format integer pesewas as '₵190.00' without floating-point errors.
 */
function formatPesewas(pesewas) {
  const num = Number(pesewas);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Pesewas must be a non-negative integer: ${pesewas}`);
  }
  const cedis = Math.floor(num / 100);
  const rem = String(num % 100).padStart(2, '0');
  return `₵${cedis.toLocaleString('en-US')}.${rem}`;
}

function formatPesewasAscii(pesewas) {
  const num = Number(pesewas);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Pesewas must be a non-negative integer: ${pesewas}`);
  }
  const cedis = Math.floor(num / 100);
  const rem = String(num % 100).padStart(2, '0');
  return `GHS ${cedis.toLocaleString('en-US')}.${rem}`;
}

/**
 * Convert a GHS decimal string/number (e.g. "190.50") to integer pesewas (19050).
 */
function ghsToPesewas(ghsValue) {
  const str = String(ghsValue).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) {
    throw new Error(`Invalid GHS amount: ${ghsValue}`);
  }
  const [whole, frac = ''] = str.split('.');
  return Number.parseInt(whole, 10) * 100 + Number.parseInt(frac.padEnd(2, '0'), 10);
}

module.exports = {
  TIMEZONE,
  parseAccraDateTime,
  toAccraDateString,
  toAccraCompactDate,
  formatAccraDate,
  formatAccraDateShort,
  formatAccraTime,
  formatAccraDateTime,
  formatPesewas,
  formatPesewasAscii,
  ghsToPesewas,
};
