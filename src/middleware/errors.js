'use strict';

class AppError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function notFoundHandler(req, res) {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: 'Endpoint not found.' },
    });
  }
  return res.status(404).render('public/error', {
    title: 'Page not found',
    statusCode: 404,
    message: 'The page you are looking for could not be found.',
    supportContacts: res.locals.supportContacts || [],
  });
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  let statusCode = err.statusCode || 500;
  let code = err.code || 'INTERNAL_ERROR';
  let message = err.message || 'An unexpected error occurred.';
  let details = err.details || undefined;

  if (err.name === 'CastError') {
    statusCode = 400;
    code = 'INVALID_ID';
    message = 'Invalid identifier provided.';
  } else if (err.name === 'ValidationError') {
    statusCode = 400;
    code = 'VALIDATION_ERROR';
    message = 'Validation failed.';
    details = Object.values(err.errors || {}).map((e) => e.message);
  } else if (err.code === 11000) {
    statusCode = 409;
    code = 'DUPLICATE_RECORD';
    message = 'A conflicting record already exists.';
  }

  if (statusCode >= 500 && process.env.NODE_ENV === 'production') {
    console.error('[ERROR]', { path: req.path, method: req.method, code, msg: err.message });
    message = 'Something went wrong on our side. Please try again.';
    details = undefined;
  } else if (statusCode >= 500 && process.env.NODE_ENV !== 'test') {
    console.error('[ERROR]', err);
  }

  if (req.path.startsWith('/api/')) {
    return res.status(statusCode).json({
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
    });
  }

  return res.status(statusCode).render('public/error', {
    title: statusCode === 404 ? 'Not Found' : 'Error',
    statusCode,
    message,
    supportContacts: res.locals.supportContacts || [],
  });
}

module.exports = { AppError, asyncHandler, notFoundHandler, errorHandler };
