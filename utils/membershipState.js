// One place that knows how a member's summary fields (plan, paymentStatus, endDate) relate to
// their membershipHistory. membershipHistory is the record of truth; the User fields are a
// summary of its latest entry. Used by the data-health check/repair tool and by the User
// model's drift warning on every save.
const { planDurationLabel, addPlanDurationToDate } = require('./formatters');

const DAY_MS = 24 * 60 * 60 * 1000;

// Valid membershipHistory.duration: months ("1".."12") or days ("15d")
const isValidDuration = (d) => typeof d === 'string' && /^[1-9]\d*d?$/.test(d);

// The entry describing the current membership: the last one in history order
const latestEntry = (user) => {
  const h = user.membershipHistory || [];
  return h.length ? h[h.length - 1] : null;
};

const hasOpenRenewal = (user) => Boolean(user.pendingRenewal && user.pendingRenewal.requestedPlan);

/**
 * Compare a member's summary fields with their history.
 * Returns a list of issues: { code, message, fix? }.
 * `fix` is present only when the right value is certain; it holds User fields to $set.
 * Issues without `fix` need an admin to decide.
 *
 * @param {object} user  lean or hydrated User
 * @param {object} [opts] { includeEndDate = true }
 */
const checkMembership = (user, { includeEndDate = true } = {}) => {
  const issues = [];
  const latest = latestEntry(user);

  if (!latest) {
    issues.push({ code: 'no_history', message: 'Member has no membership history entries' });
    return issues;
  }

  const open = hasOpenRenewal(user);

  if (open) {
    const pendingEntry = (user.membershipHistory || []).some(
      (h) => h.type === 'renewal' && h.paymentStatus === 'pending'
    );
    if (!pendingEntry) {
      issues.push({
        code: 'renewal_request_without_entry',
        message: 'A renewal request is open but there is no pending renewal entry in history'
      });
    }
    // While a renewal is waiting, the User fields intentionally describe the old plan.
    return issues;
  }

  if (latest.paymentStatus === 'confirmed') {
    if (user.plan !== latest.plan) {
      issues.push({
        code: 'plan_mismatch',
        message: `Member plan is "${user.plan}" but the latest paid entry is "${latest.plan}"`,
        fix: { plan: latest.plan }
      });
    }
    if (user.paymentStatus !== 'confirmed') {
      issues.push({
        code: 'status_mismatch',
        message: 'Latest entry is paid but the member is marked pending',
        fix: { paymentStatus: 'confirmed' }
      });
    }
    if (includeEndDate && planDurationLabel(latest.plan) && latest.date && user.endDate &&
        !user.isFrozen && !(user.freezeHistory && user.freezeHistory.length)) {
      const expected = addPlanDurationToDate(latest.date, latest.plan);
      if (Math.abs(new Date(user.endDate).getTime() - expected.getTime()) > 1.5 * DAY_MS) {
        issues.push({
          code: 'end_date_mismatch',
          message: `End date ${new Date(user.endDate).toDateString()} differs from latest entry ` +
            `(${new Date(latest.date).toDateString()} + ${latest.plan} = ${expected.toDateString()})`
        });
      }
    }
  } else if (latest.type === 'join') {
    if (user.plan !== latest.plan) {
      issues.push({
        code: 'plan_mismatch',
        message: `Member plan is "${user.plan}" but their pending join entry is "${latest.plan}"`,
        fix: { plan: latest.plan }
      });
    }
    if (user.paymentStatus === 'confirmed') {
      issues.push({
        code: 'status_mismatch',
        message: 'Member is marked paid but their join entry is still pending: confirm the entry or mark the member pending'
      });
    }
  } else {
    issues.push({
      code: 'orphan_pending_renewal',
      message: 'Latest entry is a pending renewal but no renewal request is open: approve or remove it'
    });
  }

  return issues;
};

/**
 * History entries whose duration is missing/"null"/garbage.
 * Returns [{ entryId, from, to }] where `to` is null if the plan has no known duration.
 */
const badDurations = (user) =>
  (user.membershipHistory || [])
    .filter((h) => !isValidDuration(h.duration))
    .map((h) => ({ entryId: h._id, from: h.duration ?? null, to: planDurationLabel(h.plan) }));

module.exports = { isValidDuration, latestEntry, checkMembership, badDurations };
