'use strict';

const express = require('express');
const { requireAdminPage } = require('../middleware/auth');

const router = express.Router();

router.get('/login', (req, res) => {
  if (req.admin) {
    return res.redirect('/admin');
  }
  return res.render('admin/login', { title: 'Admin Sign In' });
});

router.get('/', requireAdminPage, (req, res) => {
  res.render('admin/dashboard', {
    title: 'Admin Dashboard',
    admin: req.admin,
  });
});

module.exports = router;
