/**
 * Environment Configuration Validator
 * Validates essential environment variables on startup to prevent silent runtime failures.
 */

const logger = require('../utils/logger');

const validateEnv = () => {
  const critical = [
    { key: 'MONGODB_URI', label: 'MongoDB Connection URI' },
    { key: 'JWT_SECRET', label: 'JWT Secret Key' }
  ];

  const recommended = [
    { key: 'FRONTEND_URL', label: 'Frontend URL for CORS' },
    { key: 'CLOUDINARY_CLOUD_NAME', label: 'Cloudinary Cloud Name' },
    { key: 'CLOUDINARY_API_KEY', label: 'Cloudinary API Key' },
    { key: 'CLOUDINARY_API_SECRET', label: 'Cloudinary API Secret' }
  ];

  const missingCritical = critical.filter(item => !process.env[item.key]);
  if (missingCritical.length > 0) {
    console.error('\n❌ CRITICAL CONFIGURATION ERROR: Missing required environment variables:');
    missingCritical.forEach(item => {
      console.error(`   - ${item.key} (${item.label})`);
    });
    console.error('Please configure these in your .env file before running the server.\n');
    if (process.env.NODE_ENV === 'production') {
      process.exit(1);
    }
  }

  const missingRecommended = recommended.filter(item => !process.env[item.key]);
  if (missingRecommended.length > 0) {
    missingRecommended.forEach(item => {
      logger.warn(`Config warning: Optional environment variable ${item.key} is not set.`);
    });
  }
};

module.exports = { validateEnv };
