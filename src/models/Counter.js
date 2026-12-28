'use strict';

const mongoose = require('mongoose');

const counterSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
    },
  },
  { versionKey: false }
);

const Counter = mongoose.model('Counter', counterSchema);

/**
 * Atomically allocate the next sequence number for a named counter.
 * Participates in MongoDB transaction session when supplied.
 */
async function nextSequence(counterId, session = null) {
  const opts = { upsert: true, new: true };
  if (session) opts.session = session;
  const doc = await Counter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    opts
  );
  return doc.seq;
}

module.exports = Counter;
module.exports.nextSequence = nextSequence;
