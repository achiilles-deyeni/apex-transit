'use strict';

const { generateOpaqueToken, safeEqualString } = require('../utils/crypto');
const { AppError } = require('./errors');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function ensureCsrfToken(req, res, next) {
  if (req.session) {
    if (!req.session.csrfToken) {
      req.session.csrfToken = generateOpaqueToken(24);
    }
    res.locals.csrfToken = req.session.csrfToken;
  } else {
    res.locals.csrfToken = '';
  }
  next();
}

function verifyCsrf(req, _res, next) {
  if (SAFE_METHODS.has(req.method)) return next();

  // Webhook uses cryptographic HMAC signature instead of browser session CSRF
  if (req.originalUrl && req.originalUrl.startsWith('/api/webhooks/')) {
    return next();
  }

  const expected = req.session && req.session.csrfToken;
  const provided =
    req.get('x-csrf-token') ||
    (req.body && typeof req.body._csrf === 'string' ? req.body._csrf : '');

  if (!expected || !provided || !safeEqualString(expected, provided)) {
    return next(new AppError(403, 'INVALID_CSRF', 'Security token invalid or expired. Please refresh and try again.'));
  }

  return next();
}

module.exports = { ensureCsrfToken, verifyCsrf };
