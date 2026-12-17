const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const Settings = require('../models/Settings');
const { protect } = require('../middleware/auth');
const { getBillingState, clearBillingCache } = require('../services/billingService');
const logger = require('../utils/logger');

// Any signed-in staff: drives the banner / lock screen. (protect lets this path through when locked.)
router.get('/status', protect, async (req, res) => {
  try {
    const st = await getBillingState();
    res.json({ status: 'success', data: st });
  } catch (e) {
    res.status(500).json({ status: 'error', message: 'Could not read billing status' });
  }
});

// ── Vendor only: you extend / suspend a client gym. Needs BILLING_VENDOR_KEY. ──
const vendorAuth = (req, res, next) => {
  const key = process.env.BILLING_VENDOR_KEY || '';
  const given = String(req.get('x-billing-key') || '');
  if (key.length < 24) return res.status(404).json({ status: 'error', message: 'Not found' });
  const a = Buffer.from(key);
  const b = Buffer.from(given);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ status: 'error', message: 'Invalid billing key' });
  }
  next();
};

router.get('/vendor', vendorAuth, async (req, res) => {
  const s = await Settings.findOne().select('systemSubscription gymInfo.name').lean();
  res.json({ status: 'success', gym: s?.gymInfo?.name, subscription: s?.systemSubscription, state: await getBillingState({ fresh: true }) });
});

// Body: { extendDays?: number, expiryDate?: 'YYYY-MM-DD', status?: 'active'|'inactive', plan?, transactionId? }
router.post('/vendor', vendorAuth, async (req, res) => {
  try {
    const { extendDays, expiryDate, status, plan, transactionId } = req.body || {};
    const s = await Settings.findOne();
    if (!s) return res.status(404).json({ status: 'error', message: 'Settings not found' });
    const sub = s.systemSubscription || {};

    if (expiryDate) {
      const d = new Date(expiryDate);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ status: 'error', message: 'Invalid expiryDate' });
      d.setHours(23, 59, 59, 999);
      sub.expiryDate = d;
    } else if (extendDays !== undefined) {
      const n = Number(extendDays);
      if (!Number.isInteger(n) || n < 1 || n > 3660) return res.status(400).json({ status: 'error', message: 'extendDays must be 1–3660' });
      // Extend from the later of today or the current expiry, so paying early never loses days.
      const from = Math.max(Date.now(), sub.expiryDate ? new Date(sub.expiryDate).getTime() : 0);
      const d = new Date(from + n * 86400000);
      d.setHours(23, 59, 59, 999);
      sub.expiryDate = d;
      sub.lastPaymentDate = new Date();
    }
    if (status !== undefined) {
      if (!['active', 'inactive'].includes(status)) return res.status(400).json({ status: 'error', message: 'status must be active or inactive' });
      sub.status = status;
    }
    if (plan) sub.plan = String(plan).slice(0, 40);
    if (transactionId) sub.transactionId = String(transactionId).slice(0, 80);

    s.systemSubscription = sub;
    s.markModified('systemSubscription');
    await s.save();
    clearBillingCache();
    logger.info('Billing updated by vendor: %j', { expiryDate: sub.expiryDate, status: sub.status, plan: sub.plan });
    res.json({ status: 'success', gym: s.gymInfo && s.gymInfo.name, subscription: s.systemSubscription, state: await getBillingState({ fresh: true }) });
  } catch (e) {
    logger.error('billing vendor update failed: %s', e.message);
    res.status(500).json({ status: 'error', message: 'Update failed' });
  }
});

module.exports = router;
