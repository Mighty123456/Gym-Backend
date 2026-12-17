// Error monitoring (Sentry). Must be required before anything else in server.js.
// Inactive unless SENTRY_DSN is set, so local/dev runs are unaffected.
require('dotenv').config();

const enabled = Boolean(process.env.SENTRY_DSN);

// Only load the (large) Sentry SDK when it will actually be used: requiring it costs
// cold-start time on every serverless instance even when SENTRY_DSN is unset.
// Callers must check `sentryEnabled` before touching `Sentry` (null when disabled).
const Sentry = enabled ? require('@sentry/node') : null;

if (enabled) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0.1),
    sendDefaultPii: false,
    beforeSend(event) {
      // Never ship credentials or member PII to a third party
      if (event.request) {
        delete event.request.cookies;
        delete event.request.data;
        if (event.request.headers) {
          delete event.request.headers.authorization;
          delete event.request.headers.cookie;
          delete event.request.headers['x-webhook-secret'];
        }
      }
      return event;
    }
  });
}

module.exports = { Sentry, sentryEnabled: enabled };
