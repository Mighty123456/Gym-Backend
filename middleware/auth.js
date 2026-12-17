const jwt = require('jsonwebtoken');
const APIError = require('../utils/APIError');
const Admin = require('../models/Admin');
const { getSettings } = require('../utils/formatters');
const { resolveEffectivePermissions } = require('../utils/permissions');

// Short-lived, per-instance cache of verified admins: Map<adminId, { tokenVersion, expiresAt }>.
// On Vercel each serverless instance has its own Map, so a logout/password reset on one
// instance cannot evict entries on another. The short TTL bounds that window: a revoked
// token can be accepted by another warm instance for at most ADMIN_CACHE_TTL_MS.
// Entries are version-checked, so a token with a different tokenVersion always goes to the DB.
const adminCache = new Map();
const ADMIN_CACHE_TTL_MS = 30 * 1000;
const ADMIN_CACHE_MAX = 500;

const cacheAdmin = (id, tokenVersion, staffRole, name, permissions) => {
  if (adminCache.size >= ADMIN_CACHE_MAX) {
    // Evict the oldest entry (Map keeps insertion order)
    adminCache.delete(adminCache.keys().next().value);
  }
  adminCache.delete(id); // re-insert so it moves to the newest position
  adminCache.set(id, { tokenVersion, staffRole, name, permissions, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS });
};

// Call after bumping an admin's tokenVersion (logout, password reset) so this instance
// stops accepting old tokens immediately.
exports.invalidateAdminCache = (id) => {
  if (id) adminCache.delete(String(id));
};

exports.invalidateAllAdminCache = () => {
  adminCache.clear();
};

// CSRF guard for cookie-authenticated requests. The admin cookie is SameSite=None in
// production (frontend and API are on different sites), so a malicious page could make the
// browser send it. Bearer-header auth is immune (attackers can't set that header cross-site),
// so only cookie-sourced tokens on state-changing methods need the check: the request must
// come from one of our own origins (Origin header, or Referer as a fallback).
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const isTrustedCookieRequest = (req) => {
  if (SAFE_METHODS.has(req.method)) return true;
  const allowed = (req.app && req.app.locals && req.app.locals.allowedOrigins) || [];
  let origin = req.get('origin');
  if (!origin) {
    const referer = req.get('referer');
    if (referer) {
      try { origin = new URL(referer).origin; } catch (e) { origin = null; }
    }
  }
  if (!origin) return false;
  if (process.env.NODE_ENV === 'development' && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return true;
  return allowed.includes(origin.replace(/\/$/, ''));
};

const csrfRejected = (res) => res.status(403).json({
  status: 'error',
  message: 'Cross-site request blocked. Please retry from the app.'
});

const protectCore = async (req, res, next) => {
  try {
    // Get token from header or cookie
    let token;
    
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies && req.cookies.token) {
      if (!isTrustedCookieRequest(req)) return csrfRejected(res);
      token = req.cookies.token;
    }

    if (!token) {
      return res.status(401).json({
        status: 'error',
        message: 'Not authorized to access this route. Please login.'
      });
    }

    try {
      // Verify token
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      // Purpose-scoped tokens (e.g. 60s SSE tickets) are not general session tokens
      if (decoded.purpose && !(decoded.purpose === 'sse' && req.sseTicket)) {
        return res.status(401).json({ status: 'error', message: 'Invalid token. Please login again.' });
      }
      
      // Tokens must carry a tokenVersion (checked before touching cache or DB)
      if (decoded.tokenVersion === undefined || decoded.tokenVersion === null) {
        return res.status(401).json({
          status: 'error',
          message: 'Session has been invalidated or token is missing security version. Please log in again.'
        });
      }

      // Cache hit only if fresh AND the token's version matches the verified version
      const cached = adminCache.get(decoded.id);
      if (cached) {
        if (cached.expiresAt > Date.now() && cached.tokenVersion === decoded.tokenVersion) {
          req.user = {
            id: decoded.id,
            role: decoded.role || 'admin',
            staffRole: cached.staffRole,
            name: cached.name,
            tokenVersion: cached.tokenVersion,
            permissions: cached.permissions
          };
          return next();
        }
        adminCache.delete(decoded.id);
      }

      // Verify that the admin still exists in database and tokenVersion matches
      // Role is read from the DB (not the token) so demoting / disabling staff applies at once
      const admin = await Admin.findById(decoded.id).select('tokenVersion role isActive name permissions').lean();
      if (admin && admin.isActive === false) {
        adminCache.delete(decoded.id);
        return res.status(401).json({ status: 'error', message: 'This staff account has been disabled. Contact the gym owner.' });
      }
      if (!admin) {
        adminCache.delete(decoded.id); // Clear from cache
        return res.status(401).json({
          status: 'error',
          message: 'Admin account no longer exists'
        });
      }

      // Enforce strict tokenVersion: tokens must supply tokenVersion and match the database record
      const currentVersion = admin.tokenVersion || 0;
      if (decoded.tokenVersion !== currentVersion) {
        adminCache.delete(decoded.id);
        return res.status(401).json({
          status: 'error',
          message: 'Session has been invalidated or token is missing security version. Please log in again.'
        });
      }

      const staffRole = ['receptionist', 'trainer'].includes(admin.role) ? admin.role : 'owner';
      const settingsDoc = await getSettings();
      const permissions = resolveEffectivePermissions({ ...admin, role: staffRole }, settingsDoc);
      cacheAdmin(decoded.id, currentVersion, staffRole, admin.name || '', permissions);

      // Attach user info to request. role stays 'admin' (= signed-in staff) for existing
      // checks; staffRole carries the permission level.
      req.user = {
        id: decoded.id,
        role: decoded.role || 'admin',
        staffRole,
        name: admin.name || '',
        tokenVersion: currentVersion,
        permissions
      };
      
      next();
    } catch (jwtError) {
      console.error('JWT verification error:', jwtError);
      
      if (jwtError.name === 'TokenExpiredError') {
        return res.status(401).json({
          status: 'error',
          message: 'Your session has expired. Please login again.'
        });
      }
      
      if (jwtError.name === 'JsonWebTokenError') {
        return res.status(401).json({
          status: 'error',
          message: 'Invalid token. Please login again.'
        });
      }
      
      return res.status(401).json({
        status: 'error',
        message: 'Invalid or expired token'
      });
    }
  } catch (error) {
    console.error('Auth middleware error:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Authentication error'
    });
  }
};

// Middleware specifically for authenticated Gym Members (PWA)
// Admin auth + SaaS billing lock. When the gym's subscription is locked, every admin API
// answers 402 except auth and the billing status itself (so the lock screen can render).
// Trainers get an allow-list instead of a block-list: attendance desk, their members, plans.
const TRAINER_ALLOW = [
  ['GET', /^\/api\/auth\/verify$/],
  ['GET', /^\/api\/auth\/me$/],
  ['POST', /^\/api\/auth\/logout$/],
  ['GET', /^\/api\/billing\/status$/],
  ['GET', /^\/api\/users\/?$/],
  ['GET', /^\/api\/settings\/?$/],
  ['POST', /^\/api\/attendance\/check-in$/],
  ['GET', /^\/api\/attendance\/today$/],
  ['GET', /^\/api\/attendance\/absent$/],
  ['GET', /^\/api\/attendance\/milestones$/],
  ['GET', /^\/api\/attendance\/pending-photos$/],
  ['GET', /^\/api\/attendance\/member\/[a-f0-9]{24}$/],
  ['POST', /^\/api\/attendance\/stream-ticket$/],
  ['GET', /^\/api\/attendance\/live-stream$/],
  ['*', /^\/api\/plans\/(upload|templates)(\/[a-f0-9]{24})?$/],
  ['GET', /^\/api\/plans\/member\/[a-f0-9]{24}$/],
  ['POST', /^\/api\/plans\/member\/[a-f0-9]{24}$/],
  ['GET', /^\/api\/plans\/[a-f0-9]{24}\/pdf$/],
  ['GET', /^\/api\/pt\/?$/],
  ['POST', /^\/api\/pt\/[a-f0-9]{24}\/punch$/],
  ['POST', /^\/api\/staff\/punch$/],
  ['GET', /^\/api\/staff\/attendance$/],
];
// Extra endpoint allow-lists unlocked when a trainer is explicitly granted those sections/actions
const TRAINER_SECTION_ALLOW = {
  dashboard: [
    ['GET', /^\/api\/users\/(dashboard-summary|stats)$/],
    ['GET', /^\/api\/attendance\/milestones$/],
  ],
  inbox: [
    ['GET', /^\/api\/contact(\/summary)?$/],
    ['POST', /^\/api\/contact\/leads$/],
    ['PUT', /^\/api\/contact\/[a-f0-9]{24}$/],
  ],
  renewals: [
    ['POST', /^\/api\/users\/admin-renew\/[a-f0-9]{24}$/],
    ['PATCH', /^\/api\/users\/reject-renewal\/[a-f0-9]{24}$/],
  ],
  pt: [
    ['GET', /^\/api\/pt\/?$/],
    ['POST', /^\/api\/pt\/?$/],
    ['POST', /^\/api\/pt\/[a-f0-9]{24}\/punch$/],
    ['GET', /^\/api\/staff\/trainers$/],
  ],
  revenue: [['GET', /^\/api\/users\/membership-history\/all$/], ['GET', /^\/api\/pt\/commissions$/]],
  reports: [['GET', /^\/api\/users\/membership-history\/all$/]],
  expenses: [['*', /^\/api\/expenses(\/[a-f0-9]{24})?$/], ['GET', /^\/api\/users\/membership-history\/all$/]],
  'verify-receipt': [['GET', /^\/api\/receipt\/verify$/]],
  store: [
    ['GET', /^\/api\/store\/sales$/],
    ['POST', /^\/api\/store\/payments$/],
    ['PUT', /^\/api\/store\/sales\/[a-f0-9]{24}\/(approve|reject)$/],
  ],
  'store-revenue': [['GET', /^\/api\/store\/sales$/]],
  'website-assets': [
    ['POST', /^\/api\/gallery\/upload$/],
    ['DELETE', /^\/api\/gallery\/[a-f0-9]{24}$/],
  ],
  settings: [
    ['PUT', /^\/api\/settings\/?$/],
    ['PATCH', /^\/api\/settings\/?$/],
  ],
};
const TRAINER_ACTION_ALLOW = {
  viewRevenue: [['GET', /^\/api\/users\/membership-history\/all$/], ['GET', /^\/api\/pt\/commissions$/]],
  deleteMembers: [['DELETE', /^\/api\/users\/[a-f0-9]{24}$/]],
  importMembers: [['POST', /^\/api\/users\/bulk-import$/]],
  exportMembersPdf: [['GET', /^\/api\/receipt\/members\/download-pdf$/]],
  manageStoreProducts: [
    ['POST', /^\/api\/store\/(products|categories)$/],
    ['PUT', /^\/api\/store\/products\/[a-f0-9]{24}$/],
    ['DELETE', /^\/api\/store\/products\/[a-f0-9]{24}$/],
  ],
  deleteInquiries: [['DELETE', /^\/api\/contact\/[a-f0-9]{24}$/]],
};

// Paths that name a member: a trainer without broader dashboard/member permissions only sees assigned members.
const MEMBER_IN_PATH = /^\/api\/(?:attendance|plans)\/member\/([a-f0-9]{24})$/;
const trainerGuard = async (req, res) => {
  const path = (req.originalUrl || '').split('?')[0];
  const perms = req.user?.permissions || { sections: [], actions: {} };
  const grantedSections = Array.isArray(perms.sections) ? perms.sections : [];
  const grantedActions = perms.actions || {};

  const matches = (rules) => rules.some(([m, re]) => (m === '*' || m === req.method) && re.test(path));
  let ok = matches(TRAINER_ALLOW);
  if (!ok) {
    ok = grantedSections.some((sec) => TRAINER_SECTION_ALLOW[sec] && matches(TRAINER_SECTION_ALLOW[sec]));
  }
  if (!ok) {
    ok = Object.entries(TRAINER_ACTION_ALLOW).some(([act, rules]) => grantedActions[act] && matches(rules));
  }
  if (!ok) { res.status(403).json({ status: 'error', message: 'You do not have permission for this action.' }); return false; }

  const mm = path.match(MEMBER_IN_PATH);
  const canAccessAllMembers = grantedSections.some((s) => ['dashboard', 'renewals', 'follow-ups'].includes(s));
  if (mm && !canAccessAllMembers) {
    const User = require('../models/User');
    const assigned = await User.exists({ _id: mm[1], assignedTrainer: req.user.id });
    if (!assigned) { res.status(403).json({ status: 'error', message: 'This member is not assigned to you.' }); return false; }
  }
  return true;
};

const BILLING_OPEN = [/^\/api\/auth\//, /^\/api\/billing\//];
exports.protect = (req, res, next) => protectCore(req, res, async (err) => {
  if (err) return next(err);
  if (req.user?.staffRole === 'trainer') {
    // Fails closed: an error here must not widen a trainer's access.
    try { if (!(await trainerGuard(req, res))) return; }
    catch (e) { return res.status(503).json({ status: 'error', message: 'Please try again.' }); }
  }
  try {
    const path = (req.originalUrl || '').split('?')[0];
    if (BILLING_OPEN.some((re) => re.test(path))) return next();
    const { getBillingState } = require('../services/billingService');
    const st = await getBillingState();
    if (st.state === 'locked') {
      return res.status(402).json({ status: 'error', code: 'BILLING_LOCKED', message: 'Subscription expired. Admin access is paused until payment.' });
    }
  } catch (e) {
    // Never lock a gym out because the billing check itself failed.
  }
  next();
});

exports.protectMember = async (req, res, next) => {
  try {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies && req.cookies.memberToken) {
      if (!isTrustedCookieRequest(req)) return csrfRejected(res);
      token = req.cookies.memberToken;
    }

    if (!token) {
      return res.status(401).json({
        status: 'error',
        message: 'Member authentication required. Please log in.'
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded || decoded.role !== 'member') {
      return res.status(401).json({
        status: 'error',
        message: 'Invalid member session. Please log in again.'
      });
    }

    const User = require('../models/User');
    // Only the fields member routes need (no membershipHistory/renewals/freezeHistory arrays);
    // getMemberProfile loads the full record itself.
    const user = await User.findById(decoded.id)
      .select('name phone photo plan endDate paymentStatus isFrozen hasCustomPin isDeleted')
      .lean();
    if (!user || user.isDeleted) {
      return res.status(401).json({
        status: 'error',
        message: 'Member profile no longer exists.'
      });
    }

    req.member = user;
    req.user = user;
    next();
  } catch (error) {
    console.error('Member auth error:', error);
    return res.status(401).json({
      status: 'error',
      message: 'Invalid or expired session. Please log in again.'
    });
  }
};

// Middleware specifically for admin routes - requires admin role
exports.restrictToAdmin = async (req, res, next) => {
  try {
    // First check if user is authenticated
    if (!req.user) {
      return res.status(401).json({
        status: 'error',
        message: 'Authentication required'
      });
    }

    // Check if user has admin role
    if (req.user.role !== 'admin') {
      return res.status(403).json({
        status: 'error',
        message: 'Access denied. Admin privileges required.'
      });
    }

    next();
  } catch (error) {
    console.error('Admin restriction error:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Authorization error'
    });
  }
};

/** Owner-only routes (money, settings, staff, destructive actions). Use after protect. */
exports.ownerOnly = (req, res, next) => {
  if (!req.user) return res.status(401).json({ status: 'error', message: 'Authentication required' });
  if (req.user.staffRole !== 'owner') {
    return res.status(403).json({ status: 'error', message: 'Only the gym owner can do this.' });
  }
  next();
};

/** Check granular section / action permission. Owner always passes. Use after protect. */
exports.requireAccess = ({ section, sections, action } = {}) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ status: 'error', message: 'Authentication required' });
  if (req.user.staffRole === 'owner') return next();

  const perms = req.user.permissions || { sections: [], actions: {} };
  const grantedSections = Array.isArray(perms.sections) ? perms.sections : [];
  const grantedActions = perms.actions || {};

  if (action && grantedActions[action]) return next();
  if (section && grantedSections.includes(section)) return next();
  if (Array.isArray(sections) && sections.some((s) => grantedSections.includes(s))) return next();

  return res.status(403).json({ status: 'error', message: 'You do not have permission to access this.' });
};

/** Remove revenue figures from a JSON response for staff without viewRevenue permission. Use after protect. */
exports.hideRevenueForStaff = (req, res, next) => {
  const canSee = req.user?.staffRole === 'owner' ||
    Boolean(req.user?.permissions?.actions?.viewRevenue) ||
    Boolean(req.user?.permissions?.sections?.includes('revenue'));
  if (canSee) return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body && body.data && typeof body.data === 'object') {
      const { totalRevenue, ...rest } = body.data; // eslint-disable-line no-unused-vars
      body = { ...body, data: rest };
    }
    return json(body);
  };
  next();
};

exports.restrictTo = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        status: 'error',
        message: 'Authentication required'
      });
    }
    
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        status: 'error',
        message: 'Not authorized to access this route'
      });
    }
    next();
  };
}; 