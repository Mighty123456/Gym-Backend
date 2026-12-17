const mongoose = require('mongoose');

const isServerless = Boolean(process.env.VERCEL);

// One in-flight connection promise shared by every caller. Previously a second caller
// during connect got `undefined` back immediately (isConnecting flag) and ran queries
// against a connection that wasn't ready yet.
let connectPromise = null;

const options = {
  // Each serverless instance handles ~1 request at a time and many instances can be warm at
  // once, so a big per-instance pool just multiplies Atlas connections (M0 caps at 500).
  maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE) || (isServerless ? 5 : 20),
  serverSelectionTimeoutMS: 5000,   // Fail fast if DB is unreachable (5s)
  socketTimeoutMS: 45000,           // Close idle sockets after 45s
  connectTimeoutMS: 10000,          // Give up initial connection after 10s
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const connectOnce = async (maxRetries) => {
  for (let attempt = 0; ; attempt++) {
    try {
      const conn = await mongoose.connect(process.env.MONGODB_URI, options);
      console.log(`MongoDB Connected Successfully: ${conn.connection.host}`);

      // Warm the settings cache in the background — not on the request's critical path
      try {
        const { refreshSettingsCache } = require('../utils/formatters');
        Promise.resolve(refreshSettingsCache()).catch((e) =>
          console.warn('Could not pre-warm settings cache:', e.message));
      } catch (e) {
        console.warn('Could not pre-warm settings cache:', e.message);
      }
      return conn;
    } catch (err) {
      console.error(`MongoDB Connection Error (Attempt ${attempt + 1}/${maxRetries + 1}):`, err.message);
      if (attempt >= maxRetries) {
        if (err.name === 'MongoNetworkError' || String(err.message).includes('ECONNREFUSED')) {
          console.log('\x1b[33m%s\x1b[0m', 'Please verify your IP whitelist in MongoDB Atlas Network Access.');
        }
        throw err;
      }
      const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
      console.log(`Retrying MongoDB connection in ${delay / 1000}s...`);
      await sleep(delay);
    }
  }
};

/**
 * Connect (or reuse the existing/in-flight connection). Resolves when the DB is ready;
 * rejects if it can't connect. Never exits the process: on serverless that kills the
 * instance for every request, and a long-running server can retry on the next request.
 */
const connectDB = () => {
  if (mongoose.connection.readyState === 1) return Promise.resolve(mongoose.connection);
  if (!connectPromise) {
    // Serverless: few quick retries (a request is waiting). Long-running server: more.
    connectPromise = connectOnce(isServerless ? 1 : 5).catch((err) => {
      connectPromise = null; // allow the next request to try again
      throw err;
    });
  }
  return connectPromise;
};

/** Express middleware: wait for the DB before handling a request; 503 if it's unreachable. */
connectDB.ensureConnected = async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    res.status(503).json({
      status: 'error',
      message: 'Database temporarily unavailable. Please try again in a moment.'
    });
  }
};

// Monitor DB connection events
mongoose.connection.on('disconnected', () => {
  // The cached promise is already resolved; keeping it would hand every later request the
  // dead connection and never call connect again. Clear it so the next request reconnects.
  connectPromise = null;
  console.warn('⚠️ MongoDB connection lost. Mongoose will attempt to reconnect...');
});

mongoose.connection.on('reconnected', () => {
  console.log('✅ MongoDB connection re-established.');
});

module.exports = connectDB;
