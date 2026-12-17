/**
 * Express 5 Compatible NoSQL Query Sanitizer
 * Strips MongoDB operator keys ($ prefix and dot notation) from req.body and req.query.
 *
 * Express 5 note: req.query is a prototype *getter* that re-parses the query string on
 * every access, so mutating it in place is lost on the next read. We parse once, sanitize,
 * and shadow the getter with an own data property so controllers see the cleaned object.
 *
 * Multipart note: multer populates req.body *after* this global middleware runs, so
 * multer instances must be wrapped with sanitizeMultipart() (see below).
 *
 * req.params needs no key sanitizing: its keys come from route definitions and its values
 * are always strings (cannot carry $-operator objects).
 */

const isPlainObject = (v) => v !== null && typeof v === 'object';

const sanitizeObject = (obj, seen = new WeakSet()) => {
  if (!isPlainObject(obj) || seen.has(obj)) return obj;
  seen.add(obj);

  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.')) {
      delete obj[key];
    } else if (isPlainObject(obj[key])) {
      sanitizeObject(obj[key], seen);
    }
  }
  return obj;
};

const sanitizeQuery = (req) => {
  const query = sanitizeObject(req.query); // one parse, then sanitize that object
  Object.defineProperty(req, 'query', {
    value: query,
    writable: true,
    configurable: true,
    enumerable: true
  });
};

const sanitizeInput = (req, res, next) => {
  if (req.body) sanitizeObject(req.body);
  sanitizeQuery(req);
  next();
};

// Wrap a multer instance so every middleware it produces sanitizes req.body afterwards.
const sanitizeMultipart = (multerInstance) => {
  const wrap = (factory) => (...args) => {
    const mw = factory.apply(multerInstance, args);
    return (req, res, next) =>
      mw(req, res, (err) => {
        if (!err && req.body) sanitizeObject(req.body);
        next(err);
      });
  };
  return {
    single: wrap(multerInstance.single),
    array: wrap(multerInstance.array),
    fields: wrap(multerInstance.fields),
    any: wrap(multerInstance.any),
    none: wrap(multerInstance.none)
  };
};

module.exports = sanitizeInput;
module.exports.sanitizeObject = sanitizeObject;
module.exports.sanitizeMultipart = sanitizeMultipart;
