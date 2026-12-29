'use strict';

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const mongoose = require('mongoose');
const { env } = require('./config/env');
const { sanitizeRequest } = require('./middleware/sanitize');
const { ensureCsrfToken } = require('./middleware/csrf');
const { attachAdmin } = require('./middleware/auth');
const { generalApiLimiter } = require('./middleware/rateLimit');
const { notFoundHandler, errorHandler } = require('./middleware/errors');
const webhookRoutes = require('./routes/webhook.routes');
const publicApiRoutes = require('./routes/public.api');
const publicPageRoutes = require('./routes/public.pages');
const adminApiRoutes = require('./routes/admin.api');
const adminPageRoutes = require('./routes/admin.pages');

function createApp({ sessionStore = null } = {}) {
  const app = express();

  if (env.TRUST_PROXY > 0) {
    app.set('trust proxy', env.TRUST_PROXY);
  }

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://js.paystack.co', 'https://maps.googleapis.com'],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: [
            "'self'",
            'data:',
            'blob:',
            'https://maps.googleapis.com',
            'https://maps.gstatic.com',
            'https://*.gstatic.com',
            'https://maps.google.com',
          ],
          connectSrc: ["'self'", 'https://api.paystack.co', 'https://maps.googleapis.com'],
          frameSrc: ['https://checkout.paystack.com', 'https://maps.google.com', 'https://www.google.com'],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
          workerSrc: ["'self'", 'blob:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
        },
      },
    })
  );

  app.use(compression());
  app.use(express.static(path.join(__dirname, 'public'), { maxAge: env.NODE_ENV === 'production' ? '7d' : 0 }));

  // Paystack webhook route MUST be mounted BEFORE express.json() so it receives the raw Buffer.
  app.use('/api/webhooks', webhookRoutes);

  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(sanitizeRequest);

  // Session store (MongoStore in dev/prod; default MemoryStore only when explicitly overridden in tests)
  const store =
    sessionStore ||
    (env.NODE_ENV === 'test'
      ? undefined
      : MongoStore.create({
          client: mongoose.connection.getClient(),
          collectionName: 'sessions',
          ttl: 60 * 60 * 24,
        }));

  app.use(
    session({
      name: 'apx_sid',
      secret: env.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      store,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.NODE_ENV === 'production',
        maxAge: 24 * 60 * 60 * 1000,
      },
    })
  );

  app.use(ensureCsrfToken);
  app.use(attachAdmin);

  app.use('/api/admin', generalApiLimiter, adminApiRoutes);
  app.use('/admin', adminPageRoutes);
  app.use('/api', generalApiLimiter, publicApiRoutes);
  app.use('/', publicPageRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
