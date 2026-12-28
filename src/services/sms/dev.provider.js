'use strict';

const crypto = require('crypto');
const { SmsProvider } = require('./provider.interface');
const { maskPhone } = require('../../utils/phone');

class DevSmsProvider extends SmsProvider {
  get name() {
    return 'dev';
  }

  async send({ to, sender, message }) {
    const messageId = `dev_${crypto.randomBytes(6).toString('hex')}`;
    if (process.env.NODE_ENV !== 'test') {
      console.log(`[SMS:DEV] From=${sender} To=${maskPhone(to)} Id=${messageId} | ${message}`);
    }
    return { success: true, messageId, status: 'simulated' };
  }
}

module.exports = { DevSmsProvider };
