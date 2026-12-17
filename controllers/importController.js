// Bulk import of existing members from a spreadsheet (CSV parsed in the browser, sent as JSON rows).
// Meant for onboarding a gym that already has members: no emails/WhatsApp are sent and the
// dates/amounts in the sheet are kept as-is. `dryRun: true` validates without saving.
const User = require('../models/User');
const logger = require('../utils/logger');
const {
  computeSubscriptionStatus, addPlanDurationToDate, planDurationLabel,
  getSettings, getPlanAmountAsync,
} = require('../utils/formatters');
const { invalidateUserCaches } = require('./userController');

const MAX_ROWS = 2000;
const DEFAULT_PHOTO = 'https://res.cloudinary.com/dovjfipbt/image/upload/v1744948014/default-avatar';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const str = (v) => (v == null ? '' : String(v).trim());

// Accepts 2026-03-15, 15/03/2026, 15-03-2026, 15.03.2026 (day first, Indian style).
const parseDate = (v) => {
  const s = str(v);
  if (!s) return null;
  let y, m, d;
  let mt = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (mt) [, y, m, d] = mt;
  else if ((mt = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) {
    [, d, m, y] = mt;
    if (y.length === 2) y = `20${y}`;
  } else return undefined;
  const date = new Date(Number(y), Number(m) - 1, Number(d));
  if (date.getFullYear() !== Number(y) || date.getMonth() !== Number(m) - 1 || date.getDate() !== Number(d)) return undefined;
  date.setHours(0, 0, 0, 0);
  return date;
};

const normGender = (v) => {
  const s = str(v).toLowerCase();
  if (!s) return 'Male';
  if (['m', 'male', 'man'].includes(s)) return 'Male';
  if (['f', 'female', 'woman'].includes(s)) return 'Female';
  if (['o', 'other'].includes(s)) return 'Other';
  return undefined;
};

const normPhone = (v) => {
  let s = str(v).replace(/[\s\-()]/g, '');
  if (!s) return '';
  s = s.replace(/^(\+?91)(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '');
  return /^\d{10}$/.test(s) ? s : undefined;
};

// Match "3months", "3 Months", "3" or "Quarterly"-free text to a plan key in Settings by duration.
const buildPlanMatcher = (pricing) => {
  const keys = Object.keys(pricing || {});
  const byLabel = new Map();
  keys.forEach((k) => { const l = planDurationLabel(k); if (l && !byLabel.has(l)) byLabel.set(l, k); });
  return (v) => {
    const s = str(v);
    if (!s) return null;
    const exact = keys.find((k) => k.toLowerCase() === s.toLowerCase());
    if (exact) return exact;
    const label = planDurationLabel(/^\d+$/.test(s) ? `${s}months` : s);
    return (label && byLabel.get(label)) || null;
  };
};

exports.bulkImportMembers = async (req, res) => {
  try {
    const { rows, dryRun = false } = req.body || {};
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ status: 'error', message: 'No rows to import.' });
    }
    if (rows.length > MAX_ROWS) {
      return res.status(400).json({ status: 'error', message: `At most ${MAX_ROWS} rows per import.` });
    }

    const settings = await getSettings();
    const pricingRaw = settings && settings.planPricing;
    const pricing = pricingRaw && typeof pricingRaw.toObject === 'function'
      ? pricingRaw.toObject()
      : pricingRaw instanceof Map ? Object.fromEntries(pricingRaw) : (pricingRaw || {});
    const matchPlan = buildPlanMatcher(pricing);

    // Existing emails/phones, to skip duplicates instead of failing on the unique index.
    const emails = rows.map((r) => str(r.email).toLowerCase()).filter(Boolean);
    const phones = rows.map((r) => normPhone(r.phone)).filter(Boolean);
    const existing = await User.find({ $or: [{ email: { $in: emails } }, { phone: { $in: phones } }] })
      .select('email phone').lean();
    const takenEmails = new Set(existing.map((u) => u.email));
    const takenPhones = new Set(existing.map((u) => u.phone).filter(Boolean));

    const results = [];
    const docs = [];
    const today = new Date(); today.setHours(0, 0, 0, 0);

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const rowNo = i + 1;
      const errors = [];
      const name = str(r.name);
      const email = str(r.email).toLowerCase();
      const phone = normPhone(r.phone);
      const gender = normGender(r.gender);
      const plan = matchPlan(r.plan);
      const startDate = parseDate(r.startDate) ?? today;
      const joinDate = parseDate(r.joinDate);
      const endDateIn = parseDate(r.endDate);
      const payMethod = str(r.paymentMethod).toLowerCase() || 'cash';
      const payStatus = str(r.paymentStatus).toLowerCase() || 'confirmed';
      const amountIn = str(r.amount).replace(/[₹,\s]/g, '');

      if (!name) errors.push('Name is missing');
      if (!email && !phone) errors.push('Email or phone is missing');
      else if (email && !EMAIL_RE.test(email)) errors.push('Email is not valid');
      const resolvedEmail = email || (phone ? `walkin.${phone}@noemail.local` : '');
      if (phone === undefined) errors.push('Phone must be 10 digits');
      if (gender === undefined) errors.push('Gender must be Male, Female or Other');
      if (!plan) errors.push(str(r.plan) ? `Unknown plan "${str(r.plan)}"` : 'Plan is missing');
      if (startDate === undefined) errors.push('Start date is not valid (use DD/MM/YYYY)');
      if (joinDate === undefined) errors.push('Join date is not valid');
      if (endDateIn === undefined) errors.push('End date is not valid');
      if (!['cash', 'online', 'upi'].includes(payMethod)) errors.push('Payment method must be cash or online');
      if (!['confirmed', 'pending', 'paid'].includes(payStatus)) errors.push('Payment status must be confirmed or pending');
      if (amountIn && !(Number(amountIn) >= 0)) errors.push('Amount is not a number');

      if (resolvedEmail && takenEmails.has(resolvedEmail)) errors.push('Email already exists');
      if (phone && takenPhones.has(phone)) errors.push('Phone already exists');

      if (errors.length) { results.push({ row: rowNo, name, status: 'error', errors }); continue; }

      const endDate = endDateIn || addPlanDurationToDate(startDate, plan);
      if (endDate <= startDate) {
        results.push({ row: rowNo, name, status: 'error', errors: ['End date must be after start date'] });
        continue;
      }
      if (resolvedEmail) takenEmails.add(resolvedEmail);
      if (phone) takenPhones.add(phone);

      const paymentMethod = payMethod === 'upi' ? 'online' : payMethod;
      const paymentStatus = payStatus === 'paid' ? 'confirmed' : payStatus;
      const amount = amountIn ? Number(amountIn) : await getPlanAmountAsync(plan);

      docs.push({
        row: rowNo,
        data: {
          name, email: resolvedEmail, gender,
          ...(phone ? { phone } : {}),
          address: str(r.address) || 'Gym Member',
          plan,
          originalJoinDate: joinDate || startDate,
          startDate, endDate,
          paymentMethod, paymentStatus,
          subscriptionStatus: computeSubscriptionStatus(endDate),
          photo: DEFAULT_PHOTO,
          membershipHistory: [{
            type: 'join', date: startDate, duration: planDurationLabel(plan) || '1',
            amount: Number(amount) || 0, paymentMode: paymentMethod, plan, paymentStatus,
            paidAt: paymentStatus === 'confirmed' ? startDate : undefined,
            notes: 'Imported from CSV',
          }],
        },
      });
      results.push({ row: rowNo, name, status: 'ok', plan, endDate });
    }

    let created = 0;
    if (!dryRun && docs.length) {
      // Save one by one so model validation/hooks run and one bad row can't sink the rest.
      for (const d of docs) {
        try {
          await new User(d.data).save();
          created++;
        } catch (e) {
          const r = results.find((x) => x.row === d.row);
          r.status = 'error';
          r.errors = [e.code === 11000 ? 'Duplicate email or phone' : e.message];
        }
      }
      if (created) invalidateUserCaches();
      logger.info('CSV import by %s: %d created, %d rows', req.user && req.user.id, created, rows.length);
    }

    const failed = results.filter((r) => r.status === 'error').length;
    res.json({
      status: 'success',
      dryRun: !!dryRun,
      summary: { total: rows.length, valid: rows.length - failed, failed, created },
      results,
    });
  } catch (err) {
    logger.error('bulkImportMembers failed: %s', err.message);
    res.status(500).json({ status: 'error', message: 'Import failed. Please try again.' });
  }
};
