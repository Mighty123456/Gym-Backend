// SaaS billing state for this gym's install (you, the vendor, bill the gym; the gym owner
// cannot change any of this from the admin panel).
//
// Timeline around systemSubscription.expiryDate:
//   active    → more than WARN_DAYS before expiry (no banner)
//   due_soon  → within WARN_DAYS before expiry   (yellow banner)
//   grace     → expired, within GRACE_DAYS after (red banner, countdown)
//   locked    → after the grace period, or status set to 'inactive' (admin panel paused)
//
// Enforcement is OFF unless BILLING_ENFORCED=true, so an install you haven't set up for
// billing (like your own gym) is never locked by an old trial date.
const Settings = require('../models/Settings');

const DAY = 24 * 60 * 60 * 1000;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
const enforced = () => String(process.env.BILLING_ENFORCED || '').toLowerCase() === 'true';
const warnDays = () => num(process.env.BILLING_WARN_DAYS, 7);
const graceDays = () => num(process.env.BILLING_GRACE_DAYS, 5);

let cache = null; // { at, value }
const CACHE_MS = 60 * 1000;

const vendorContact = () => ({
  name: process.env.BILLING_VENDOR_NAME || '',
  phone: process.env.BILLING_VENDOR_PHONE || '',
  email: process.env.BILLING_VENDOR_EMAIL || '',
  payUrl: process.env.BILLING_PAY_URL || '',
});

const computeState = (sub, now = new Date()) => {
  const base = { enforced: enforced(), contact: vendorContact(), plan: sub?.plan || '', expiryDate: sub?.expiryDate || null };
  if (!base.enforced) return { ...base, state: 'active', daysLeft: null };
  if (sub?.status === 'inactive') return { ...base, state: 'locked', reason: 'suspended', daysLeft: 0 };
  const exp = sub?.expiryDate ? new Date(sub.expiryDate) : null;
  if (!exp || Number.isNaN(exp.getTime())) return { ...base, state: 'active', daysLeft: null };

  const msLeft = exp.getTime() - now.getTime();
  if (msLeft > warnDays() * DAY) return { ...base, state: 'active', daysLeft: Math.ceil(msLeft / DAY) };
  if (msLeft > 0) return { ...base, state: 'due_soon', daysLeft: Math.ceil(msLeft / DAY) };

  const lockAt = exp.getTime() + graceDays() * DAY;
  const graceLeft = lockAt - now.getTime();
  if (graceLeft > 0) return { ...base, state: 'grace', daysLeft: Math.ceil(graceLeft / DAY), lockAt: new Date(lockAt) };
  return { ...base, state: 'locked', reason: 'expired', daysLeft: 0 };
};

const getBillingState = async ({ fresh = false } = {}) => {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return computeState(cache.sub);
  const s = await Settings.findOne().select('systemSubscription').lean();
  cache = { at: Date.now(), sub: s?.systemSubscription || null };
  return computeState(cache.sub);
};

const clearBillingCache = () => { cache = null; };

module.exports = { getBillingState, computeState, clearBillingCache, enforced };
