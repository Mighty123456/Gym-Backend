const logger = require('../utils/logger');

const errorHandler = (err, req, res, next) => {
  const statusCode = err.status || err.statusCode || 500;
  const context = {
    requestId: req.id,
    method: req.method,
    path: req.originalUrl,
    status: statusCode,
    userId: req.user?.id || req.user?._id
  };

  if (statusCode >= 500) {
    logger.error(err.message || 'Unhandled error', { ...context, stack: err.stack, errName: err.name });
  } else {
    logger.warn(err.message || 'Request error', context);
  }

  if (err.name === 'NodemailerError') {
    return res.status(500).json({
      status: 'error',
      message: 'Failed to send email',
      error: err.message,
      requestId: req.id
    });
  }

  const isProduction = process.env.NODE_ENV === 'production';

  res.status(statusCode).json({
    status: 'error',
    message: (statusCode >= 500 && isProduction) ? 'Internal server error' : (err.message || 'Internal server error'),
    error: isProduction ? undefined : err.message,
    requestId: req.id
  });
};

module.exports = errorHandler;
