/**
 * In-Memory Route-Level Response Caching Middleware
 * Caches JSON responses for read-heavy routes for a specified TTL (in seconds).
 *
 * Per process: on Vercel each warm instance has its own copy, so a clearCache() on one
 * instance doesn't reach the others. Keep TTLs short on data that admins change.
 * Bounded: keys include the query string, so without a cap the Map could grow forever.
 */
const cacheStore = new Map(); // insertion order = oldest first
const MAX_ENTRIES = 200;

const setBounded = (key, entry) => {
  cacheStore.delete(key); // re-insert as newest
  if (cacheStore.size >= MAX_ENTRIES) {
    const now = Date.now();
    // Drop expired entries first; if still full, evict the oldest
    for (const [k, v] of cacheStore) {
      if (v.expiresAt <= now) cacheStore.delete(k);
    }
    while (cacheStore.size >= MAX_ENTRIES) {
      cacheStore.delete(cacheStore.keys().next().value);
    }
  }
  cacheStore.set(key, entry);
};

/**
 * Middleware factory for caching GET responses
 * @param {number} durationSeconds - Cache expiration time in seconds (default: 60)
 */
const cacheResponse = (durationSeconds = 60) => {
  return (req, res, next) => {
    // Only cache GET requests
    if (req.method !== 'GET') {
      return next();
    }

    // Owner and receptionist can get different bodies for the same URL (e.g. revenue hidden)
    const key = `__cache__${req.user?.staffRole || 'public'}__${req.originalUrl || req.url}`;
    const cachedEntry = cacheStore.get(key);

    if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-TTL', Math.ceil((cachedEntry.expiresAt - Date.now()) / 1000));
      if (cachedEntry.cacheControl) {
        res.setHeader('Cache-Control', cachedEntry.cacheControl);
      }
      return res.status(cachedEntry.status).json(cachedEntry.body);
    }
    if (cachedEntry) cacheStore.delete(key); // expired

    // Intercept res.json to capture response
    const originalJson = res.json.bind(res);

    res.json = (body) => {
      // Only cache successful 200 responses
      if (res.statusCode === 200) {
        setBounded(key, {
          status: res.statusCode,
          body,
          cacheControl: res.getHeader('Cache-Control'),
          expiresAt: Date.now() + (durationSeconds * 1000)
        });
        res.setHeader('X-Cache', 'MISS');
      }
      return originalJson(body);
    };

    next();
  };
};

/**
 * Clear specific or all cache entries
 * @param {string|RegExp} [pattern] - Optional URL pattern to invalidate
 */
const clearCache = (pattern) => {
  if (!pattern) {
    cacheStore.clear();
    return;
  }

  for (const key of cacheStore.keys()) {
    if (typeof pattern === 'string' && key.includes(pattern)) {
      cacheStore.delete(key);
    } else if (pattern instanceof RegExp && pattern.test(key)) {
      cacheStore.delete(key);
    }
  }
};

module.exports = {
  cacheResponse,
  clearCache
};
