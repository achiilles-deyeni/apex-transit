'use strict';

/**
 * Abstract SMS provider contract.
 * Every provider adapter must implement `name` and `async send({ to, sender, message })`.
 * Must return `{ success: true, messageId: string, status: 'sent' | 'simulated' }`
 * or throw an Error on delivery failure.
 */
class SmsProvider {
  get name() {
    throw new Error('SmsProvider.name must be implemented');
  }

  // eslint-disable-next-line no-unused-vars
  async send({ to, sender, message }) {
    throw new Error('SmsProvider.send() must be implemented');
  }
}

module.exports = { SmsProvider };
