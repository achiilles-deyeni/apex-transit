'use strict';

const express = require('express');
const {
  verifyPaystackWebhookSignature,
  processConfirmedPaystackData,
} = require('../services/payment.service');

const router = express.Router();

// Uses express.raw() so HMAC is ALWAYS computed against the exact raw bytes Paystack signed
router.post(
  '/paystack',
  express.raw({ type: 'application/json', limit: '1mb' }),
  async (req, res) => {
    const rawBody = req.body;
    const verification = verifyPaystackWebhookSignature({
      rawBody,
      headers: req.headers,
    });

    if (!verification.valid) {
      return res.status(401).json({
        error: { code: 'INVALID_SIGNATURE', message: 'Invalid webhook signature.' },
      });
    }

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({
        error: { code: 'INVALID_JSON', message: 'Malformed JSON payload.' },
      });
    }

    try {
      if (event && event.event === 'charge.success' && event.data) {
        const eventKey = `${event.event}:${event.data.id || event.data.reference}`;
        await processConfirmedPaystackData(event.data, { webhookEventKey: eventKey });
      }
      return res.sendStatus(200);
    } catch (err) {
      console.error('[WEBHOOK:PAYSTACK] Processing error:', err.message);
      return res.sendStatus(500);
    }
  }
);

module.exports = router;
