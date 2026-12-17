const logger = require('./logger');

let waitUntil = null;
try {
  // On Vercel, keeps the function alive until the task finishes even after the
  // response is sent (otherwise the instance can be frozen mid-email).
  // Outside Vercel it is a harmless no-op.
  ({ waitUntil } = require('@vercel/functions'));
} catch { /* not installed / not on Vercel */ }

/**
 * Run a non-critical side effect (email, WhatsApp, receipt PDF) without making
 * the HTTP response wait for it. Failures are logged, never thrown.
 */
const runInBackground = (label, task) => {
  const started = Date.now();
  const p = Promise.resolve()
    .then(task)
    .then(() => logger.debug('background task done', { task: label, ms: Date.now() - started }))
    .catch((err) => logger.error('background task failed', { task: label, message: err?.message, stack: err?.stack }));
  if (waitUntil) {
    try { waitUntil(p); } catch { /* no request context (local / cron) */ }
  }
  return p;
};

module.exports = { runInBackground };
