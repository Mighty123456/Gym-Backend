const User = require('../models/User');
const logger = require('../utils/logger');

/**
 * ORIGINAL DEFAULT PRICES — prices that were hardcoded before the Settings
 * feature existed. All legacy members registered under these prices.
 * DO NOT change these values — they are historical ground truth for old records.
 */
const ORIGINAL_DEFAULT_PRICES = {
  '1month': 1500,
  '2month': 2500,
  '3month': 3500,
  '6month': 5000,
  'yearly': 8000
};

const DURATION_MAP = {
  '1month': 1,
  '2month': 2,
  '3month': 3,
  '6month': 6,
  'yearly': 12
};

/**
 * POST /api/migrate/backfill-membership-history
 *
 * One-time migration: creates a confirmed membershipHistory entry for every
 * legacy member who has paymentStatus='confirmed' but no membershipHistory.
 *
 * Uses the original hardcoded default prices — the prices that were in place
 * when these members originally registered. This is the only accurate source
 * of truth we have for pre-history-tracking registrations.
 *
 * Safe to run multiple times (idempotent): members who already have a
 * confirmed join entry are skipped.
 */
exports.backfillMembershipHistory = async (req, res) => {
  try {
    logger.info('Starting membershipHistory backfill migration...');

    // Find all confirmed members who have no confirmed 'join' entry in history
    const allUsers = await User.find({
      paymentStatus: 'confirmed',
      isDeleted: { $ne: true }
    }).select('name plan startDate paymentMethod membershipHistory');

    let backfilled = 0;
    let skipped = 0;
    const skippedNames = [];

    for (const user of allUsers) {
      const history = user.membershipHistory || [];

      // Check if a confirmed join entry already exists
      const hasConfirmedJoin = history.some(
        h => h.type === 'join' && h.paymentStatus === 'confirmed'
      );

      if (hasConfirmedJoin) {
        skipped++;
        skippedNames.push(user.name);
        continue;
      }

      // Remove any stale pending join entries (shouldn't exist for confirmed users, but clean up)
      user.membershipHistory = history.filter(
        h => !(h.type === 'join' && h.paymentStatus === 'pending')
      );

      // Create history entry with the ORIGINAL default price for their plan
      const originalPrice = ORIGINAL_DEFAULT_PRICES[user.plan];
      if (!originalPrice) {
        logger.warn('Unknown plan "%s" for user %s — skipping', user.plan, user.name);
        skipped++;
        continue;
      }

      user.membershipHistory.push({
        type: 'join',
        date: user.startDate || user.createdAt || new Date(),
        duration: String(DURATION_MAP[user.plan] || 1),
        amount: originalPrice,
        paymentMode: user.paymentMethod || 'cash',
        plan: user.plan,
        paymentStatus: 'confirmed'
      });

      await user.save();
      backfilled++;
      logger.info('Backfilled history for %s — plan: %s, amount: %d', user.name, user.plan, originalPrice);
    }

    if (backfilled > 0) {
      const { clearMembershipHistoryCache } = require('../utils/cacheManager');
      clearMembershipHistoryCache();
    }

    logger.info('Migration complete. Backfilled: %d, Skipped (already had history): %d', backfilled, skipped);

    res.status(200).json({
      status: 'success',
      message: 'Migration complete',
      data: {
        backfilled,
        skipped,
        total: allUsers.length,
        note: 'Legacy members now have membershipHistory entries with original default prices (1m:₹1500, 2m:₹2500, 3m:₹3500, 6m:₹5000, yearly:₹8000)'
      }
    });
  } catch (error) {
    logger.error('Migration failed: %s', error.message);
    res.status(500).json({
      status: 'error',
      message: 'Migration failed: ' + error.message
    });
  }
};

/**
 * GET /api/migrate/status
 * Check how many members still need backfilling (dry-run preview).
 */
exports.getMigrationStatus = async (req, res) => {
  try {
    const allConfirmed = await User.find({
      paymentStatus: 'confirmed',
      isDeleted: { $ne: true }
    }).select('name plan membershipHistory');

    let needsBackfill = 0;
    let alreadyMigrated = 0;

    for (const user of allConfirmed) {
      const hasConfirmedJoin = (user.membershipHistory || []).some(
        h => h.type === 'join' && h.paymentStatus === 'confirmed'
      );
      if (hasConfirmedJoin) alreadyMigrated++;
      else needsBackfill++;
    }

    res.status(200).json({
      status: 'success',
      data: {
        totalConfirmedMembers: allConfirmed.length,
        alreadyMigrated,
        needsBackfill,
        migrationRequired: needsBackfill > 0
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
};

// ---------------------------------------------------------------------------
// paidAt backfill
// ---------------------------------------------------------------------------
const DAY_MS = 24 * 60 * 60 * 1000;
const istMonthKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);

/**
 * Best-effort reconstruction of WHEN a confirmed history entry was paid.
 * Returns { paidAt, source } or null when there's no trustworthy evidence
 * (the revenue charts then keep falling back to entry.date).
 *
 * @param user        lean user doc (createdAt, renewals, membershipHistory)
 * @param entry       one membershipHistory subdoc
 * @param paymentsByRef Map transactionRef/orderId -> paidAt (online payments)
 * @param usedRenewals Set of renewal indexes already matched for this user
 */
const inferPaidAt = (user, entry, paymentsByRef, usedRenewals, now = new Date()) => {
  const valid = (d) => d && !isNaN(new Date(d).getTime()) && new Date(d) <= now;

  // 1. Online payment: exact gateway confirmation time
  if (entry.transactionId && paymentsByRef.has(entry.transactionId)) {
    const paidAt = paymentsByRef.get(entry.transactionId);
    if (valid(paidAt)) return { paidAt: new Date(paidAt), source: 'payment' };
  }

  // 2. Renewal: the renewals[] record for the same plan + start date
  if (entry.type === 'renewal' && Array.isArray(user.renewals)) {
    const entryStart = new Date(entry.date).getTime();
    let best = -1;
    let bestDiff = Infinity;
    user.renewals.forEach((r, i) => {
      if (usedRenewals.has(i) || r.plan !== entry.plan || !r.startDate || !valid(r.renewedAt)) return;
      const diff = Math.abs(new Date(r.startDate).getTime() - entryStart);
      if (diff <= 1.5 * DAY_MS && diff < bestDiff) { best = i; bestDiff = diff; }
    });
    if (best >= 0) {
      usedRenewals.add(best);
      return { paidAt: new Date(user.renewals[best].renewedAt), source: 'renewal' };
    }
  }

  // 3. Join whose plan started noticeably after registration: paid at registration
  if (entry.type === 'join' && valid(user.createdAt) &&
      new Date(entry.date).getTime() - new Date(user.createdAt).getTime() > DAY_MS) {
    return { paidAt: new Date(user.createdAt), source: 'registration' };
  }

  return null;
};
exports.inferPaidAt = inferPaidAt;

/**
 * POST /api/migrate/backfill-paid-at            -> dry run (preview only)
 * POST /api/migrate/backfill-paid-at?apply=true -> write changes
 *
 * Fills membershipHistory[].paidAt for confirmed entries that lack it, so
 * revenue charts place old payments in the month the money was collected.
 * Never changes amounts/dates; only sets paidAt where it is still missing,
 * so it is idempotent and safe to re-run.
 */
exports.backfillPaidAt = async (req, res) => {
  const apply = req.query.apply === 'true';
  try {
    const Payment = require('../models/Payment');
    const payments = await Payment.find({ status: 'paid', paidAt: { $ne: null } })
      .select('transactionRef orderId paidAt').lean();
    const paymentsByRef = new Map();
    for (const p of payments) {
      if (p.transactionRef) paymentsByRef.set(p.transactionRef, p.paidAt);
      if (p.orderId) paymentsByRef.set(p.orderId, p.paidAt);
    }

    // Include deleted members: their past payments still count as revenue
    const users = await User.find({ 'membershipHistory.0': { $exists: true } })
      .select('name createdAt renewals membershipHistory').lean();

    const ops = [];
    const stats = { scanned: 0, alreadySet: 0, inferred: 0, monthChanged: 0, unresolved: 0, bySource: {} };
    const samples = [];

    for (const user of users) {
      const usedRenewals = new Set();
      for (const entry of user.membershipHistory || []) {
        if (entry.paymentStatus !== 'confirmed') continue;
        stats.scanned++;
        if (entry.paidAt) { stats.alreadySet++; continue; }

        const result = inferPaidAt(user, entry, paymentsByRef, usedRenewals);
        if (!result) { stats.unresolved++; continue; }

        stats.inferred++;
        stats.bySource[result.source] = (stats.bySource[result.source] || 0) + 1;
        const moved = istMonthKey(result.paidAt) !== istMonthKey(entry.date);
        if (moved) {
          stats.monthChanged++;
          if (samples.length < 25) {
            samples.push({
              member: user.name, type: entry.type, amount: entry.amount,
              fromMonth: istMonthKey(entry.date), toMonth: istMonthKey(result.paidAt), source: result.source
            });
          }
        }

        ops.push({
          updateOne: {
            filter: { _id: user._id },
            // arrayFilters re-check paidAt is still missing -> never overwrites live data
            update: { $set: { 'membershipHistory.$[e].paidAt': result.paidAt } },
            arrayFilters: [{ 'e._id': entry._id, 'e.paidAt': { $exists: false } }]
          }
        });
      }
    }

    let modified = 0;
    if (apply && ops.length) {
      for (let i = 0; i < ops.length; i += 500) {
        const r = await User.bulkWrite(ops.slice(i, i + 500), { ordered: false });
        modified += r.modifiedCount;
      }
      const { clearMembershipHistoryCache } = require('../utils/cacheManager');
      clearMembershipHistoryCache();
      logger.info('paidAt backfill applied', { modified, ...stats });
    }

    res.status(200).json({
      status: 'success',
      data: {
        mode: apply ? 'applied' : 'dry-run (add ?apply=true to write)',
        ...stats,
        modified,
        samplesOfMovedRevenue: samples,
        note: 'Unresolved entries keep using their original date in revenue charts.'
      }
    });
  } catch (error) {
    logger.error('paidAt backfill failed', { message: error.message, stack: error.stack });
    res.status(500).json({ status: 'error', message: 'Backfill failed: ' + error.message });
  }
};

// ---------------------------------------------------------------------------
// Data health: bad durations + member summary fields that disagree with history
// ---------------------------------------------------------------------------
const { checkMembership, badDurations } = require('../utils/membershipState');

const HEALTH_FIELDS = 'name phone plan endDate paymentStatus isFrozen freezeHistory pendingRenewal isDeleted membershipHistory';

const scanDataHealth = async () => {
  // Durations: every member, deleted ones too (their history still feeds revenue)
  const users = await User.find({}).select(HEALTH_FIELDS).lean();

  const durationOps = [];
  const unfixableDurations = [];
  let badDurationCount = 0;
  const memberOps = [];
  const members = [];
  const byCode = {};

  for (const user of users) {
    for (const d of badDurations(user)) {
      badDurationCount++;
      if (d.to) {
        durationOps.push({
          updateOne: {
            filter: { _id: user._id },
            update: { $set: { 'membershipHistory.$[e].duration': d.to } },
            arrayFilters: [{ 'e._id': d.entryId, 'e.duration': d.from }]
          }
        });
      } else if (unfixableDurations.length < 50) {
        const entry = user.membershipHistory.find(h => String(h._id) === String(d.entryId));
        unfixableDurations.push({ userId: user._id, name: user.name, plan: entry?.plan, duration: d.from });
      }
    }

    if (user.isDeleted) continue;
    const issues = checkMembership(user);
    if (!issues.length) continue;
    issues.forEach(i => { byCode[i.code] = (byCode[i.code] || 0) + 1; });

    const fix = Object.assign({}, ...issues.filter(i => i.fix).map(i => i.fix));
    if (Object.keys(fix).length) {
      // Guard on the values we read, so a member edited meanwhile is left alone
      memberOps.push({
        updateOne: {
          filter: { _id: user._id, plan: user.plan, paymentStatus: user.paymentStatus, 'pendingRenewal.requestedPlan': { $in: [null, ''] } },
          update: { $set: fix }
        }
      });
    }
    members.push({
      userId: user._id,
      name: user.name,
      phone: user.phone,
      issues: issues.map(i => ({ code: i.code, message: i.message, autoFix: Boolean(i.fix) }))
    });
  }

  const Payment = require('../models/Payment');
  const needsReview = await Payment.countDocuments({
    $or: [{ needsReview: true }, { 'meta.needsReview': true }],
    reviewedAt: null
  });

  return {
    durationOps,
    memberOps,
    report: {
      durations: {
        bad: badDurationCount,
        autoFixable: durationOps.length,
        needAdmin: badDurationCount - durationOps.length,
        needAdminSamples: unfixableDurations
      },
      membership: {
        membersWithIssues: members.length,
        autoFixable: memberOps.length,
        byCode,
        members: members.slice(0, 200)
      },
      paymentsNeedingReview: needsReview
    }
  };
};

/** GET /api/migrate/data-health — report only, writes nothing */
exports.getDataHealth = async (req, res) => {
  try {
    const { report } = await scanDataHealth();
    res.status(200).json({ status: 'success', data: report });
  } catch (error) {
    logger.error('Data health scan failed', { message: error.message, stack: error.stack });
    res.status(500).json({ status: 'error', message: 'Data health scan failed: ' + error.message });
  }
};

/**
 * POST /api/migrate/data-health/repair
 * Applies only the certain fixes: durations derivable from the plan, and plan/paymentStatus
 * that must match the latest history entry. Everything else is left for the admin.
 * Idempotent: re-running after success changes nothing.
 */
exports.repairDataHealth = async (req, res) => {
  try {
    const { durationOps, memberOps } = await scanDataHealth();
    const run = async (ops) => {
      let modified = 0;
      for (let i = 0; i < ops.length; i += 500) {
        const r = await User.bulkWrite(ops.slice(i, i + 500), { ordered: false });
        modified += r.modifiedCount;
      }
      return modified;
    };
    const durationsFixed = await run(durationOps);
    const membersFixed = await run(memberOps);

    const { clearMembershipHistoryCache } = require('../utils/cacheManager');
    clearMembershipHistoryCache();
    logger.info('Data health repair applied', { durationsFixed, membersFixed });

    const { report } = await scanDataHealth();
    res.status(200).json({ status: 'success', data: { durationsFixed, membersFixed, after: report } });
  } catch (error) {
    logger.error('Data health repair failed', { message: error.message, stack: error.stack });
    res.status(500).json({ status: 'error', message: 'Data health repair failed: ' + error.message });
  }
};
