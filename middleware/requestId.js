const crypto = require('crypto');

// Tags every request with an id (reuses a safe upstream X-Request-Id if present)
// so a user-reported error can be matched to the exact log line / Sentry event.
module.exports = (req, res, next) => {
  const incoming = req.headers['x-request-id'];
  req.id = (typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming)) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
};
