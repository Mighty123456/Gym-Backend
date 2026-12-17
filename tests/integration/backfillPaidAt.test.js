const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startDb, stopDb, clearDb, makeUser, callController } = require('./setup');

let User, Payment, migration;
before(async () => {
  await startDb();
  User = require('../../models/User');
  Payment = require('../../models/Payment');
  migration = require('../../controllers/migrationController');
});
after(stopDb);
beforeEach(clearDb);

const d = (s) => new Date(s);

describe('inferPaidAt', () => {
  const now = d('2026-11-23T00:00:00Z');

  test('prefers the online payment confirmation time', () => {
    const r = migration.inferPaidAt(
      { renewals: [] },
      { type: 'renewal', plan: '1month', date: d('2026-12-15'), transactionId: 'TX1' },
      new Map([['TX1', d('2026-11-20T10:00:00Z')]]), new Set(), now);
    assert.equal(r.source, 'payment');
    assert.equal(r.paidAt.toISOString(), '2026-11-20T10:00:00.000Z');
  });

  test('matches a renewal by plan + start date and uses renewedAt', () => {
    const user = { renewals: [
      { plan: '3month', startDate: d('2026-12-15'), renewedAt: d('2026-11-18') },
      { plan: '1month', startDate: d('2026-12-15'), renewedAt: d('2026-11-20') }
    ] };
    const r = migration.inferPaidAt(user, { type: 'renewal', plan: '1month', date: d('2026-12-15T05:00:00Z') }, new Map(), new Set(), now);
    assert.equal(r.source, 'renewal');
    assert.equal(r.paidAt.toISOString(), d('2026-11-20').toISOString());
  });

  test('does not reuse one renewal record for two entries', () => {
    const user = { renewals: [{ plan: '1month', startDate: d('2026-12-15'), renewedAt: d('2026-11-20') }] };
    const used = new Set();
    const entry = { type: 'renewal', plan: '1month', date: d('2026-12-15') };
    assert.ok(migration.inferPaidAt(user, entry, new Map(), used, now));
    assert.equal(migration.inferPaidAt(user, entry, new Map(), used, now), null);
  });

  test('join with a later start date uses registration time; same-day join is left alone', () => {
    const user = { createdAt: d('2026-10-01'), renewals: [] };
    assert.equal(migration.inferPaidAt(user, { type: 'join', date: d('2026-10-10') }, new Map(), new Set(), now).source, 'registration');
    assert.equal(migration.inferPaidAt(user, { type: 'join', date: d('2026-10-01T12:00:00Z') }, new Map(), new Set(), now), null);
  });

  test('ignores evidence dated in the future', () => {
    const r = migration.inferPaidAt(
      { renewals: [] },
      { type: 'renewal', plan: '1month', date: d('2027-01-01'), transactionId: 'TX9' },
      new Map([['TX9', d('2027-01-01')]]), new Set(), now);
    assert.equal(r, null);
  });
});

describe('POST /api/migrate/backfill-paid-at', () => {
  const seed = async () => {
    const user = await makeUser({
      renewals: [{
        plan: '1month', startDate: d('2026-09-15'), endDate: d('2026-10-15'), paymentMethod: 'cash',
        renewedAt: d('2026-08-28T06:00:00Z'), previousPlan: '1month', previousAmount: 1500, newAmount: 1500
      }],
      membershipHistory: [
        { type: 'renewal', date: d('2026-09-15'), duration: '1', amount: 1500, paymentMode: 'cash', plan: '1month', paymentStatus: 'confirmed' },
        { type: 'renewal', date: d('2026-10-15'), duration: '1', amount: 1500, paymentMode: 'online', plan: '1month', paymentStatus: 'confirmed', transactionId: 'TXA' },
        { type: 'renewal', date: d('2026-11-15'), duration: '1', amount: 1500, paymentMode: 'cash', plan: '1month', paymentStatus: 'confirmed' }, // no evidence
        { type: 'renewal', date: d('2026-12-15'), duration: '1', amount: 1500, paymentMode: 'cash', plan: '1month', paymentStatus: 'pending' }  // not revenue
      ]
    });
    await Payment.create({ orderId: 'ORD-A', transactionRef: 'TXA', amount: 1500, status: 'paid', paidAt: d('2026-10-02T09:00:00Z'), user: user._id });
    return user;
  };

  test('dry run reports but writes nothing', async () => {
    const user = await seed();
    const res = await callController(migration.backfillPaidAt, { query: {} });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.inferred, 2);
    assert.equal(res.body.data.unresolved, 1);
    assert.equal(res.body.data.monthChanged, 1); // online one stays in October
    assert.equal(res.body.data.modified, 0);
    const after = await User.findById(user._id).lean();
    assert.ok(after.membershipHistory.every(h => !h.paidAt));
  });

  test('apply sets paidAt only where inferred, and re-running changes nothing', async () => {
    const user = await seed();
    const first = await callController(migration.backfillPaidAt, { query: { apply: 'true' } });
    assert.equal(first.body.data.modified, 2);

    const after = await User.findById(user._id).lean();
    const [cashRenewal, onlineRenewal, noEvidence, pending] = after.membershipHistory;
    assert.equal(cashRenewal.paidAt.toISOString(), '2026-08-28T06:00:00.000Z');
    assert.equal(onlineRenewal.paidAt.toISOString(), '2026-10-02T09:00:00.000Z');
    assert.equal(noEvidence.paidAt, undefined);
    assert.equal(pending.paidAt, undefined);
    // amounts / dates untouched
    assert.equal(cashRenewal.amount, 1500);
    assert.equal(cashRenewal.date.toISOString(), d('2026-09-15').toISOString());

    const second = await callController(migration.backfillPaidAt, { query: { apply: 'true' } });
    assert.equal(second.body.data.modified, 0);
    assert.equal(second.body.data.alreadySet, 2);
  });
});
