'use strict';

const { AppError } = require('./errors');

function validate(schema, source = 'body') {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const details = result.error.issues.map((i) => ({
        field: i.path.join('.'),
        message: i.message,
      }));
      return next(new AppError(400, 'VALIDATION_ERROR', 'Please check your input and try again.', details));
    }
    req[source] = result.data;
    return next();
  };
}

module.exports = { validate };
