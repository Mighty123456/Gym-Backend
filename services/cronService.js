const cron = require('node-cron');
const { checkExpiredSubscriptions } = require('./subscriptionService');
const logger = require('../utils/logger');

// Check subscriptions every day at midnight (00:00)
const scheduleSubscriptionCheck = () => {
  cron.schedule('0 0 * * *', async () => {
    try {
      logger.info('Running scheduled midnight subscription check...');
      await checkExpiredSubscriptions();
    } catch (err) {
      logger.error('Error during scheduled subscription check: %s', err.message);
    }
  }, {
    scheduled: true,
    timezone: 'Asia/Kolkata'
  });
};

// Optional external ping keep-alive for platforms with auto-sleep
const initKeepAlive = () => {
  const url = process.env.BACKEND_URL;
  if (process.env.NODE_ENV === 'production' && url && process.env.ENABLE_INTERNAL_PING === 'true') {
    logger.info('Internal keep-alive scheduled for %s', url);
    cron.schedule('*/14 * * * *', () => {
      const https = require('https');
      https.get(url, (res) => {
        logger.info('Keep-alive ping status: %s', res.statusCode);
      }).on('error', (err) => {
        logger.error('Keep-alive ping failed: %s', err.message);
      });
    });
  }
};

const initCronJobs = () => {
  // Guard against duplicate cron runs in PM2 cluster mode
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance !== undefined && instance !== '0') {
    console.log(`ℹ️ PM2 worker instance #${instance}: skipping duplicate cron scheduler.`);
    return;
  }

  scheduleSubscriptionCheck();
  initKeepAlive();
  console.log('✅ Cron jobs initialized (node-cron, primary instance)');
};

module.exports = {
  initCronJobs
};
