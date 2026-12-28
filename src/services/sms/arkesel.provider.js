'use strict';

const { SmsProvider } = require('./provider.interface');

const ARKESEL_SEND_URL = 'https://sms.arkesel.com/api/v2/sms/send';

/**
 * Arkesel SMS API v2 adapter.
 * Docs: POST https://sms.arkesel.com/api/v2/sms/send
 * Header: `api-key: YOUR_API_KEY`
 * Body: `{ sender, message, recipients: ["+233..."], sandbox: boolean }`
 */
class ArkeselSmsProvider extends SmsProvider {
  constructor({ apiKey, sandbox = false, timeoutMs = 15000 } = {}) {
    super();
    if (!apiKey) {
      throw new Error('ArkeselSmsProvider requires apiKey');
    }
    this.apiKey = apiKey;
    this.sandbox = Boolean(sandbox);
    this.timeoutMs = timeoutMs;
  }

  get name() {
    return 'arkesel';
  }

  async send({ to, sender, message }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(ARKESEL_SEND_URL, {
        method: 'POST',
        headers: {
          'api-key': this.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sender: String(sender).slice(0, 11),
          message: String(message),
          recipients: [to],
          sandbox: this.sandbox,
        }),
        signal: controller.signal,
      });

      const payload = await response.json().catch(() => ({}));

      if (!response.ok || payload.status !== 'success') {
        const reason =
          payload.message ||
          payload.error ||
          `Arkesel HTTP ${response.status}`;
        throw new Error(`Arkesel send failed: ${reason}`);
      }

      const data = Array.isArray(payload.data) ? payload.data[0] : payload.data;
      return {
        success: true,
        messageId: (data && data.id) || null,
        status: this.sandbox ? 'simulated' : 'sent',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { ArkeselSmsProvider, ARKESEL_SEND_URL };
