'use strict';

const { env } = require('../config/env');
const { expireOverdueHolds } = require('../services/booking.service');
const { autoAssignSeatsPastCutoff } = require('../services/seat.service');
const {
  sendExpiringReservationWarnings,
  sendTripDepartureReminders,
} = require('../services/notification.service');
const { retryFailedSms } = require('../services/sms/sms.service');

let intervalHandle = null;
let isRunning = false;
let lastRunAt = null;
let lastResult = null;

async function runSchedulerTick({ now = new Date() } = {}) {
  if (isRunning) {
    return { skipped: true };
  }
  isRunning = true;
  try {
    const expired = await expireOverdueHolds({ now, notify: true });
    const warnings = await sendExpiringReservationWarnings({ now });
    const autoSeats = await autoAssignSeatsPastCutoff({ now, notify: true });
    const reminders = await sendTripDepartureReminders({ now });
    const retries = await retryFailedSms({ now });

    lastRunAt = now;
    lastResult = { expired, warnings, autoSeats, reminders, retries };
    return lastResult;
  } catch (err) {
    console.error('[SCHEDULER] Tick error:', err.message);
    return { error: err.message };
  } finally {
    isRunning = false;
  }
}

function startScheduler() {
  if (!env.SCHEDULER_ENABLED || intervalHandle) {
    return;
  }
  const intervalMs = Math.max(5000, env.SCHEDULER_INTERVAL_MS);

  // Immediate catch-up tick after server boot / restart
  setTimeout(() => {
    runSchedulerTick().catch(() => {});
  }, 1000).unref();

  intervalHandle = setInterval(() => {
    runSchedulerTick().catch(() => {});
  }, intervalMs);
  intervalHandle.unref();
  console.log(`[SCHEDULER] Started (every ${Math.round(intervalMs / 1000)}s)`);
}

function stopScheduler() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

function getSchedulerStatus() {
  return {
    active: Boolean(intervalHandle),
    running: isRunning,
    lastRunAt,
    lastResult,
  };
}

module.exports = {
  runSchedulerTick,
  startScheduler,
  stopScheduler,
  getSchedulerStatus,
};
