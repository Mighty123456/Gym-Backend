const winston = require('winston');
const path = require('path');
const fs = require('fs');

const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

// Only create logs directory in local development (serverless filesystems like /var/task are read-only)
const logDir = path.join(__dirname, '../logs');
let canWriteLogFiles = false;
if (!isServerless && process.env.NODE_ENV === 'development') {
  try {
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    canWriteLogFiles = true;
  } catch (err) {
    console.warn('Could not create logs directory, falling back to console only');
  }
}

const logger = winston.createLogger({
  level: process.env.NODE_ENV === 'development' ? 'debug' : 'info',
  format: winston.format.combine(
    winston.format.timestamp({
      format: 'YYYY-MM-DD HH:mm:ss'
    }),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    winston.format.json()
  ),
  defaultMeta: { service: 'gym-management-api' },
  transports: [
    // Always log to console in all environments
    // Production: one JSON object per line (searchable/filterable in Vercel/Render
    // log tools). Development: coloured human-readable lines.
    new winston.transports.Console({
      format: process.env.NODE_ENV === 'production'
        ? winston.format.json()
        : winston.format.combine(
          winston.format.colorize(),
          winston.format.printf(({ timestamp, level, message, stack, service, ...meta }) => {
            const extra = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
            return `${timestamp} ${level}: ${message}${extra}${stack ? '\n' + stack : ''}`;
          })
        ),
    })
  ],
});

// Only add File transports in local development when the logs directory is writable
if (canWriteLogFiles) {
  try {
    logger.add(new winston.transports.File({ 
      filename: path.join(logDir, 'error.log'), 
      level: 'error',
      maxsize: 5242880, // 5MB
      maxFiles: 5,
    }));
    
    logger.add(new winston.transports.File({ 
      filename: path.join(logDir, 'combined.log'),
      maxsize: 5242880, // 5MB
      maxFiles: 5,
    }));
  } catch (err) {
    console.warn('Could not initialize file log transports, falling back to console only:', err.message);
  }
}

module.exports = logger;
