'use strict';

// Tests always use the simulated SMS provider, regardless of local .env settings.
process.env.NODE_ENV = 'test';
process.env.SMS_MODE = 'dev';

const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { ensureAllIndexes } = require('../src/config/db');
const { ALL_MODELS } = require('../src/models');

let replSet = null;

async function startTestDb() {
  process.env.NODE_ENV = 'test';
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri('apex-transit-test');
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  await ensureAllIndexes(ALL_MODELS);
  return uri;
}

async function clearTestDb() {
  const collections = mongoose.connection.collections;
  for (const name of Object.keys(collections)) {
    await collections[name].deleteMany({});
  }
}

async function stopTestDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
    replSet = null;
  }
}

module.exports = { startTestDb, clearTestDb, stopTestDb };
