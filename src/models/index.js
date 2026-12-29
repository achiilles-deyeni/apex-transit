'use strict';

const Stop = require('./Stop');
const Location = require('./Location');
const Route = require('./Route');
const Bus = require('./Bus');
const Trip = require('./Trip');
const Booking = require('./Booking');
const Ticket = require('./Ticket');
const Payment = require('./Payment');
const OtpChallenge = require('./OtpChallenge');
const SmsLog = require('./SmsLog');
const AdminUser = require('./AdminUser');
const AuditLog = require('./AuditLog');
const Setting = require('./Setting');
const Counter = require('./Counter');

const ALL_MODELS = [
  Stop,
  Location,
  Route,
  Bus,
  Trip,
  Booking,
  Ticket,
  Payment,
  OtpChallenge,
  SmsLog,
  AdminUser,
  AuditLog,
  Setting,
  Counter,
];

module.exports = {
  Stop,
  Location,
  Route,
  Bus,
  Trip,
  Booking,
  Ticket,
  Payment,
  OtpChallenge,
  SmsLog,
  AdminUser,
  AuditLog,
  Setting,
  Counter,
  ALL_MODELS,
};
