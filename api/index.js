'use strict';

// Vercel serverless entrypoint for the Express app.
// Connects to MongoDB once per warm function instance before creating the app,
// so MongoStore receives a live MongoClient.

const { env } = require('../src/config/env');
const { connectDB, ensureAllIndexes } = require('../src/config/db');
const { ALL_MODELS } = require('../src/models');
const { createApp } = require('../src/app');
const { startScheduler } = require('../src/jobs/scheduler');

let appPromise = null;

function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      await connectDB(env.MONGODB_URI);
      await ensureAllIndexes(ALL_MODELS);
      const app = createApp();
      // Vercel terminates TLS at the edge; trust the first proxy hop so secure
      // session cookies and client IPs are handled correctly over HTTPS.
      app.set('trust proxy', 1);
      if (env.SCHEDULER_ENABLED) {
        startScheduler();
      }
      return app;
    })().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

module.exports = async function handler(req, res) {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (err) {
    console.error('Apex Transit initialization failed:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: { code: 'SERVER_INIT_FAILED', message: 'Server initialization failed.' } });
    }
  }
};
