/**
 * Request Timeout Middleware
 * Sends a 504 for requests that hang longer than `ms`.
 *
 * Express cannot abort a handler that is already running, so after the 504 is sent the
 * handler may still try to respond later. That used to throw ERR_HTTP_HEADERS_SENT. Now,
 * once timed out, every response-writing method becomes a no-op, and req.timedOut is set
 * so long-running handlers can check it and stop early.
 */
const RESPONSE_METHODS = [
  'writeHead', 'setHeader', 'removeHeader', 'write', 'end',
  'status', 'set', 'header', 'json', 'send', 'sendStatus', 'sendFile',
  'download', 'redirect', 'cookie', 'clearCookie', 'type', 'attachment', 'render'
];

const requestTimeout = (ms = 30000) => {
  return (req, res, next) => {
    const contentType = req.headers['content-type'] || '';
    const accept = req.headers.accept || '';
    // Skip multipart uploads (can be slow) and SSE streams (long-lived by design)
    if (contentType.includes('multipart/form-data') || accept.includes('text/event-stream')) {
      return next();
    }

    req.timedOut = false;

    const timer = setTimeout(() => {
      if (res.headersSent || res.writableEnded) return;
      req.timedOut = true;
      console.warn(`⚠️ Request timed out: ${req.method} ${req.originalUrl.split('?')[0]}`);
      res.status(504).json({
        status: 'error',
        message: 'Request timed out. Please try again later.'
      });
      // Neutralise late writes from the still-running handler
      for (const m of RESPONSE_METHODS) {
        if (typeof res[m] === 'function') res[m] = function () { return this; };
      }
      req.emit('timeout');
    }, ms);

    res.on('finish', () => clearTimeout(timer));
    res.on('close', () => clearTimeout(timer));

    next();
  };
};

module.exports = requestTimeout;
