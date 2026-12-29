'use strict';
const dns = require('node:dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const { env } = require('./config/env');
const { connectDB, disconnectDB, ensureAllIndexes } = require('./config/db');
const { ALL_MODELS } = require('./models');
const { createApp } = require('./app');
const { startScheduler, stopScheduler } = require('./jobs/scheduler');

let server = null;

async function main() {
  await connectDB(env.MONGODB_URI);
  await ensureAllIndexes(ALL_MODELS);

  const app = createApp();
  server = app.listen(env.PORT, () => {
    console.log(`Apex Transit listening on ${env.APP_BASE_URL} (port ${env.PORT}, env=${env.NODE_ENV}, sms=${env.SMS_MODE})`);
  });

  startScheduler();

  const shutdown = async (signal) => {
    console.log(`Received ${signal}; shutting down gracefully...`);
    stopScheduler();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await disconnectDB();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { main };
