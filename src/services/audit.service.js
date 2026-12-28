'use strict';

const { AuditLog } = require('../models');

async function recordAudit({
  actor,
  action,
  entityType,
  entityId,
  reason = '',
  before = null,
  after = null,
  req = null,
  session = null,
}) {
  const doc = {
    actorId: actor._id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action,
    entityType,
    entityId: String(entityId),
    reason: String(reason || '').slice(0, 400),
    before,
    after,
    ip: req ? (req.ip || req.socket?.remoteAddress || '') : '',
  };

  if (session) {
    const [created] = await AuditLog.create([doc], { session });
    return created;
  }
  return AuditLog.create(doc);
}

module.exports = { recordAudit };
