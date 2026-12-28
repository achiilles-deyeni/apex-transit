'use strict';

const { AdminUser } = require('../models');
const { AppError } = require('./errors');

async function attachAdmin(req, _res, next) {
  req.admin = null;
  if (!req.session || !req.session.adminUserId) {
    return next();
  }
  try {
    const user = await AdminUser.findById(req.session.adminUserId)
      .select('name email role isActive lastLoginAt')
      .lean();
    if (user && user.isActive) {
      req.admin = user;
    } else {
      delete req.session.adminUserId;
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

function requireAdminPage(req, res, next) {
  if (!req.admin) {
    return res.redirect('/admin/login');
  }
  return next();
}

function requireAdminApi(req, _res, next) {
  if (!req.admin) {
    return next(new AppError(401, 'ADMIN_AUTH_REQUIRED', 'Please sign in to access the admin dashboard.'));
  }
  return next();
}

function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.admin) {
      return next(new AppError(401, 'ADMIN_AUTH_REQUIRED', 'Please sign in.'));
    }
    if (!allowedRoles.includes(req.admin.role)) {
      return next(
        new AppError(
          403,
          'FORBIDDEN_ROLE',
          'You do not have permission to perform this action.'
        )
      );
    }
    return next();
  };
}

module.exports = {
  attachAdmin,
  requireAdminPage,
  requireAdminApi,
  requireRole,
};
