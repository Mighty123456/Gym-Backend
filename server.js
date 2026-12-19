// Sentry must load first so it can instrument express/mongoose
const { Sentry, sentryEnabled } = require('./instrument');
require('dotenv').config();
const { validateEnv } = require('./config/env');
validateEnv();

const express = require('express');
const compression = require('compression');
const cors = require('cors');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const connectDB = require('./config/db');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const sanitizeInput = require('./middleware/sanitize');
const requestTimeout = require('./middleware/timeout');
const userRoutes = require('./routes/userRoutes');
const errorHandler = require('./middleware/error');
const path = require('path');
const fs = require('fs');
const os = require('os');
const authRoutes = require('./routes/authRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
// (emailService / subscriptionService are no longer imported here: server.js didn't use
// them, and importing them on every cold start did SMTP setup for nothing)
const healthRoutes = require('./routes/healthRoutes');
const whatsappRoutes = require('./routes/whatsappRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const expenseRoutes = require('./routes/expenseRoutes');
const storeRoutes = require('./routes/storeRoutes');
const contactRoutes = require('./routes/contactRoutes');
const galleryRoutes = require('./routes/galleryRoutes');
const { frontendUrl } = require('./config/urls');
const logger = require('./utils/logger');
const receiptRoutes = require('./routes/receiptRoutes');
const { verifyReceiptHtml } = require('./controllers/receiptController');
const migrationRoutes = require('./routes/migrationRoutes');
const attendanceRoutes = require('./routes/attendanceRoutes');
const memberRoutes = require('./routes/memberRoutes');

const app = express();

// Correlation id on every request/response/error log
app.use(require('./middleware/requestId'));

// Request timeout: 30 seconds default
app.use(requestTimeout(30000));

// Apply gzip compression to decrease payload size
app.use(compression());

// Trust reverse proxy (Vercel, Render, Cloudflare) for accurate client IP identification
app.set('trust proxy', 1);

// Security: Set security HTTP headers
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"], // Allow images from https sources
      connectSrc: ["'self'", "https:"],
    },
  },
  crossOriginResourcePolicy: { policy: "cross-origin" } // Allow cross-origin resource sharing (for PDF downloads etc)
}));

// Security: Limit requests from same API
const limiter = rateLimit({
  max: 1000, // Accommodates 3s live Attendance Desk polling + shared gym Wi-Fi
  windowMs: 10 * 60 * 1000, // 10 minutes
  message: 'Too many requests from this IP, please try again in 10 minutes!'
});
app.use('/api', limiter); // Apply to /api routes

// CORS configuration - Support strict production domains
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:3000',
  'https://stargym0205.netlify.app',
  'https://stargympetlad.netlify.app',
  'https://gymproduct.netlify.app',
  'https://gym-backend-two-brown.vercel.app',
  'https://gym-product-backend.onrender.com',
  'https://star-gym-backend.vercel.app',
  'https://star-gym-backend-xi.vercel.app',
  frontendUrl
];

// Add environment-specific origins
if (process.env.FRONTEND_URL) {
  allowedOrigins.push(process.env.FRONTEND_URL);
}
if (process.env.NETLIFY_URL) {
  allowedOrigins.push(process.env.NETLIFY_URL);
}
// Ensure no trailing slashes in allowed origins for consistency
const cleanAllowedOrigins = allowedOrigins
  .filter(Boolean)
  .map(origin => origin.replace(/\/$/, ''));
// Shared with controllers (e.g. the gym wall QR check only trusts our own site URLs)
app.locals.allowedOrigins = cleanAllowedOrigins;

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps, curl, or serverless functions)
    if (!origin) return callback(null, true);

    const isAllowed = 
      cleanAllowedOrigins.indexOf(origin) !== -1 ||
      process.env.NODE_ENV === 'development';

    if (isAllowed) {
      callback(null, true);
    } else {
      console.warn(`⚠️ CORS blocked origin: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
  exposedHeaders: ['Content-Range', 'X-Content-Range', 'Content-Disposition'],
  maxAge: 86400,
  preflightContinue: false,
  optionsSuccessStatus: 200
};

// Apply CORS middleware
app.use(cors(corsOptions));

// Body parser middleware (Limit reduced from 500mb to prevent DoS)
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(cookieParser());

// Security: Data sanitization against NoSQL query injection (Express 5 compatible)
app.use(sanitizeInput);


// Access log: concise in dev, structured via winston in production.
// :safe-url redacts credentials passed in query strings (SSE tickets, legacy ?token=).
morgan.token('safe-url', (req) =>
  (req.originalUrl || req.url).replace(/([?&](?:token|ticket)=)[^&]*/gi, '$1[REDACTED]')
);
if (process.env.NODE_ENV === 'production') {
  morgan.token('id', (req) => req.id);
  app.use(morgan(':id :method :safe-url :status :response-time ms', {
    stream: { write: (line) => logger.info(line.trim(), { type: 'access' }) }
  }));
} else {
  app.use(morgan(':method :safe-url :status :response-time ms'));
}

// Create a writable uploads directory (use /tmp on serverless)
const uploadsDir =
  process.env.UPLOAD_DIR || path.join(os.tmpdir(), 'uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (error) {
  logger.warn(
    'Uploads directory not writable; proceeding with memory storage only: %s',
    error.message
  );
}

// On Vercel the app is exported to the platform instead of listening on a port
const isServerless = Boolean(process.env.VERCEL);

// Start connecting right away (warms the connection during cold start). Requests below
// still wait for it via ensureConnected, so none run against a half-open connection.
connectDB().catch((err) => logger.error('Initial MongoDB connection failed: %s', err.message));

// Test root route
app.get('/', (req, res) => {
  res.json({
    status: 'success',
    message: 'Gym Management API is running',
    timestamp: new Date().toISOString()
  });
});

// Health checks report DB state themselves, so they're mounted before the DB gate
app.use('/api/health', healthRoutes);

// Scheduled jobs. On Vercel, node-cron can't run (instances freeze between requests), so
// Vercel Cron calls this endpoint instead (see "crons" in vercel.json). Vercel sends
// `Authorization: Bearer <CRON_SECRET>`; without CRON_SECRET set, the endpoint is disabled.
app.get('/api/cron/check-subscriptions', connectDB.ensureConnected, async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }
  try {
    const { checkExpiredSubscriptions } = require('./services/subscriptionService');
    await checkExpiredSubscriptions();
    res.json({ status: 'success', ranAt: new Date().toISOString() });
  } catch (err) {
    logger.error('Cron subscription check failed: %s', err.message);
    res.status(500).json({ status: 'error', message: 'Subscription check failed' });
  }
});

// Every other API route (and the public receipt page) waits for the DB connection
app.use(['/api', '/verify'], connectDB.ensureConnected);

// Mount routes
app.use('/api/users', userRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/store', storeRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/gallery', galleryRoutes);

// Receipt Routes
app.use('/api/receipt', receiptRoutes);
// (Removed duplicate mount at /api/members: it re-exposed every receipt route there and the
// client's /api/members/download-pdf fallback 404'd anyway — the real path was /api/members/members/...)
// Public receipt verification HTML
app.get('/verify/:receiptNumber', verifyReceiptHtml);

// Attendance Routes
app.use('/api/attendance', attendanceRoutes);

// Member App & Portal Routes (PWA)
app.use('/api/member', memberRoutes);

// Diet / workout plan templates & assignment (admin)
app.use('/api/plans', require('./routes/planRoutes'));

// Staff accounts & roles (owner only)
app.use('/api/staff', require('./routes/staffRoutes'));
app.use('/api/billing', require('./routes/billingRoutes'));
app.use('/api/pt', require('./routes/ptRoutes'));

// Admin-only migration routes (one-time data fixes)
app.use('/api/migrate', migrationRoutes);

// Background cron jobs only on a long-running server. On Vercel they'd be started on every
// cold start yet never fire reliably; /api/cron/check-subscriptions covers it there.
if (!isServerless) {
  require('./services/cronService').initCronJobs();
}

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Error handling middleware (Sentry captures first, then our JSON response)
if (sentryEnabled) Sentry.setupExpressErrorHandler(app);
app.use(errorHandler);

// 404 handler
app.use('/404', (req, res) => {
  res.status(404).json({
    status: 'fail',
    message: 'Route not found'
  });
});

// Catch-all route handler
app.use((req, res) => {
  res.status(404).json({
    status: 'error',
    message: `Route ${req.originalUrl} not found`
  });
});

// Vercel's Node runtime imports this module and calls the exported app per request;
// listening on a port there is wasted work. Locally / on a VM, start the HTTP server.
let server = null;
if (!isServerless) {
  const PORT = process.env.PORT || 3000;
  console.log('Starting server...');
  console.log('Environment:', process.env.NODE_ENV);
  console.log('Port:', PORT);
  console.log('MongoDB URI exists:', !!process.env.MONGODB_URI);

  server = app.listen(PORT, () => {
    console.log(`✅ Server running on port ${PORT}`);
    console.log(`✅ Server URL: http://localhost:${PORT}`);
  });
}

module.exports = app;

// Handle unhandled rejections
process.on('unhandledRejection', (err) => {
  logger.error('UNHANDLED REJECTION', { errName: err?.name, message: err?.message, stack: err?.stack });
  if (sentryEnabled) Sentry.captureException(err);
});

process.on('uncaughtException', (err) => {
  logger.error('UNCAUGHT EXCEPTION — shutting down', { errName: err?.name, message: err?.message, stack: err?.stack });
  if (sentryEnabled) Sentry.captureException(err);
  // State may be corrupt after an uncaught exception; flush and let the host restart us
  const flush = sentryEnabled ? Sentry.flush(2000) : Promise.resolve();
  flush.finally(() => process.exit(1));
});

// Graceful Shutdown on SIGTERM and SIGINT
const gracefulShutdown = (signal) => {
  console.log(`\n🛑 ${signal} received. Starting graceful shutdown...`);
  if (!server) {
    // Serverless: no HTTP server of our own to close
    mongoose.connection.close(false).finally(() => process.exit(0));
    return;
  }
  server.close(async () => {
    console.log('🔒 HTTP server closed.');
    try {
      await mongoose.connection.close(false);
      console.log('📦 MongoDB connection gracefully closed.');
      process.exit(0);
    } catch (err) {
      console.error('Error closing MongoDB connection:', err);
      process.exit(1);
    }
  });

  // Force close after 10s timeout if connections hang
  setTimeout(() => {
    console.error('⚠️ Could not close connections in time, forcefully shutting down');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
