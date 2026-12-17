// Tests for: duration values, member summary vs history (data-health check/repair),
// payments flagged for review, and the payment <-> history-entry link.
// Run with: npm run test:integration
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { startDb, stopDb, clearDb, makeUser, callController } = require('./setup');

let User, Payment, paymentService, userController, migration, paymentRouter, membershipState;

before(async () => {
  await startDb();
  User = require('../../models/User');
  Payment = require('../../models/Payment');
  paymentService = require('../../services/paymentService');
  userController = require('../../controllers/userController');
  migration = require('../../controllers/migrationController');
  paymentRouter = require('../../routes/paymentRoutes');
  membershipState = require('../../utils/membershipState');
});
after(stopDb);
beforeEach(clearDb);

// Last handler of an Express route (skips the `protect` middleware)
const routeHandler = (router, method, path) => {
  const layer = router.stack.find(l => l.route && l.route.path === path && l.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};

const entry = (fields = {}) => ({
  type: 'join', date: new Date(), duration: '1', amount: 1500,
  paymentMode: 'cash', plan: '1month', paymentStatus: 'confirmed', ...fields
});

// Write a history entry straight to MongoDB, bypassing validation (simulates old data)
const insertLegacyEntry = (userId, fields) =>
  User.collection.updateOne({ _id: userId }, { $push: { membershipHistory: { _id: new (require('mongoose').Types.ObjectId)(), ...entry(fields) } } });

describe('membershipHistory.duration', () => {
  test('a new entry with duration "null" is rejected', async () => {
    const user = await makeUser({ membershipHistory: [entry()] });
    user.membershipHistory.push(entry({ duration: 'null', plan: '15_days' }));
    await assert.rejects(user.save(), /duration must be months/);
  });

  test('"15d" and "12" are accepted', async () => {
    const user = await makeUser({ membershipHistory: [entry({ duration: '12', plan: 'yearly' })] });
    user.membershipHistory.push(entry({ duration: '15d', plan: '15_days' }));
    await user.save();
  });

  test('an old "null" entry does not block saving the member for other changes', async () => {
    const user = await makeUser({ membershipHistory: [entry()] });
    await insertLegacyEntry(user._id, { duration: 'null', plan: '15_days' });
    const loaded = await User.findById(user._id);
    loaded.address = 'New address';
    loaded.membershipHistory.push(entry({ type: 'renewal' }));
    await loaded.save();
  });
});

describe('checkMembership', () => {
  const { checkMembership } = require('../../utils/membershipState');
  const codes = (u) => checkMembership(u, { includeEndDate: false }).map(i => i.code);
  const base = { plan: '1month', paymentStatus: 'confirmed' };

  test('consistent member has no issues', () => {
    assert.deepEqual(codes({ ...base, membershipHistory: [entry()] }), []);
  });

  test('plan differs from latest paid entry -> fixable', () => {
    const issues = checkMembership({ ...base, plan: '3month', membershipHistory: [entry()] }, { includeEndDate: false });
    assert.deepEqual(issues.map(i => i.code), ['plan_mismatch']);
    assert.deepEqual(issues[0].fix, { plan: '1month' });
  });

  test('member pending but latest entry paid -> fixable', () => {
    const issues = checkMembership({ ...base, paymentStatus: 'pending', membershipHistory: [entry()] }, { includeEndDate: false });
    assert.deepEqual(issues[0].fix, { paymentStatus: 'confirmed' });
  });

  test('member paid but join entry pending -> needs the admin (no auto fix)', () => {
    const issues = checkMembership({ ...base, membershipHistory: [entry({ paymentStatus: 'pending' })] }, { includeEndDate: false });
    assert.equal(issues[0].code, 'status_mismatch');
    assert.equal(issues[0].fix, undefined);
  });

  test('open renewal request: old plan on the member is expected', () => {
    const u = {
      ...base,
      pendingRenewal: { requestedPlan: '3month' },
      membershipHistory: [entry(), entry({ type: 'renewal', plan: '3month', paymentStatus: 'pending' })]
    };
    assert.deepEqual(codes(u), []);
  });

  test('pending renewal entry with no open request is reported', () => {
    const u = { ...base, membershipHistory: [entry(), entry({ type: 'renewal', paymentStatus: 'pending' })] };
    assert.deepEqual(codes(u), ['orphan_pending_renewal']);
  });

  test('end date far from latest entry is reported', () => {
    const u = { ...base, endDate: new Date(Date.now() + 200 * 864e5), membershipHistory: [entry()] };
    assert.deepEqual(checkMembership(u).map(i => i.code), ['end_date_mismatch']);
  });
});

describe('data-health check and repair', () => {
  test('repairs bad durations and certain mismatches, leaves the rest, and is idempotent', async () => {
    const dayPlan = await makeUser({ plan: '15_days', membershipHistory: [entry({ plan: '15_days', duration: '15d' })] });
    await insertLegacyEntry(dayPlan._id, { plan: '15_days', duration: 'null', type: 'renewal' });

    const wrongPlan = await makeUser({ plan: '3month', membershipHistory: [entry()] });
    const ambiguous = await makeUser({ membershipHistory: [entry({ paymentStatus: 'pending' })] });
    const unknownPlan = await makeUser({ membershipHistory: [entry()] });
    await insertLegacyEntry(unknownPlan._id, { plan: 'mystery', duration: 'null', type: 'renewal', paymentStatus: 'pending' });

    const report = (await callController(migration.getDataHealth, {})).body.data;
    assert.equal(report.durations.bad, 2);
    assert.equal(report.durations.autoFixable, 1);
    assert.equal(report.durations.needAdmin, 1);
    assert.equal(report.membership.autoFixable, 1);

    const res = await callController(migration.repairDataHealth, {});
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.durationsFixed, 1);
    assert.equal(res.body.data.membersFixed, 1);

    const fixedDay = await User.findById(dayPlan._id).lean();
    assert.deepEqual(fixedDay.membershipHistory.map(h => h.duration), ['15d', '15d']);
    assert.equal((await User.findById(wrongPlan._id)).plan, '1month');
    assert.equal((await User.findById(ambiguous._id)).paymentStatus, 'confirmed', 'ambiguous member is not changed');

    const again = await callController(migration.repairDataHealth, {});
    assert.equal(again.body.data.durationsFixed, 0);
    assert.equal(again.body.data.membersFixed, 0);
  });
});

describe('online payment confirms the entry it was created for', () => {
  test('member renewal online: the order is linked to its entry and confirming it applies the renewal', async () => {
    const user = await makeUser({ renewalTokenNonce: 'n-1', membershipHistory: [entry()] });
    const token = jwt.sign({ userId: String(user._id), nonce: 'n-1', typ: 'member_renewal' }, process.env.RENEWAL_JWT_SECRET, { expiresIn: '1h' });
    const res = await callController(userController.renewMembership, { params: { token }, body: { plan: '1month', paymentMethod: 'online' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));

    const pending = await User.findById(user._id);
    const pendingEntry = pending.membershipHistory.find(h => h.paymentStatus === 'pending');
    const order = await Payment.findOne({ user: user._id });
    assert.equal(order.kind, 'renewal');
    assert.equal(String(order.historyEntryId), String(pendingEntry._id));
    assert.equal(pending.pendingRenewal.orderId, order.orderId);

    await paymentService.markPaymentPaid({ orderId: order.orderId, transactionRef: 'UTR1' });
    const done = await User.findById(user._id);
    const confirmed = done.membershipHistory.id(pendingEntry._id);
    assert.equal(confirmed.paymentStatus, 'confirmed');
    assert.equal(confirmed.paymentMode, 'online');
    assert.ok(!done.pendingRenewal || !done.pendingRenewal.requestedPlan, 'renewal request is closed');
    assert.ok(done.endDate > user.endDate);
  });

  test('a second renewal request while one is waiting gets 409', async () => {
    const user = await makeUser({ renewalTokenNonce: 'n-2', membershipHistory: [entry()] });
    const sign = (nonce) => jwt.sign({ userId: String(user._id), nonce, typ: 'member_renewal' }, process.env.RENEWAL_JWT_SECRET, { expiresIn: '1h' });
    const first = await callController(userController.renewMembership, { params: { token: sign('n-2') }, body: { plan: '1month', paymentMethod: 'cash' } });
    assert.equal(first.statusCode, 200);
    await User.updateOne({ _id: user._id }, { renewalTokenNonce: 'n-3' });
    const second = await callController(userController.renewMembership, { params: { token: sign('n-3') }, body: { plan: '1month', paymentMethod: 'cash' } });
    assert.equal(second.statusCode, 409, JSON.stringify(second.body));
  });

  test('money for an entry that is already paid is flagged for review, not applied twice', async () => {
    const user = await makeUser({ membershipHistory: [entry()] });
    const paidEntry = user.membershipHistory[0];
    const order = await Payment.create({
      orderId: 'ORD-DUP', amount: 1500, status: 'created', expiresAt: new Date(Date.now() + 6e5),
      user: user._id, kind: 'renewal', plan: '1month', historyEntryId: paidEntry._id
    });
    await paymentService.markPaymentPaid({ orderId: order.orderId, transactionRef: 'UTR2' });

    const after = await User.findById(user._id);
    assert.equal(after.endDate.getTime(), user.endDate.getTime(), 'membership not extended');
    const flagged = await Payment.findById(order._id);
    assert.equal(flagged.status, 'paid');
    assert.equal(flagged.needsReview, true);

    // Admin list shows it; resolving needs a note and removes it from the list
    const list = routeHandler(paymentRouter, 'get', '/needs-review');
    const resolve = routeHandler(paymentRouter, 'post', '/:id/resolve-review');
    let res = await callController(list, {});
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].member.name, user.name);

    res = await callController(resolve, { params: { id: String(order._id) }, body: {} });
    assert.equal(res.statusCode, 400);
    res = await callController(resolve, { params: { id: String(order._id) }, body: { note: 'Refunded via UPI' } });
    assert.equal(res.statusCode, 200);
    res = await callController(list, {});
    assert.equal(res.body.data.length, 0);
  });

  test('a stale unpaid order expires and can no longer be claimed', async () => {
    const user = await makeUser({ membershipHistory: [entry(), entry({ type: 'renewal', paymentStatus: 'pending' })] });
    const order = await Payment.create({
      orderId: 'ORD-OLD', amount: 1500, status: 'created', expiresAt: new Date(Date.now() - 2 * 3600e3),
      user: user._id, kind: 'renewal', plan: '1month', historyEntryId: user.membershipHistory[1]._id
    });
    await paymentService.expireStalePayments({ orderId: order.orderId });
    assert.equal((await Payment.findById(order._id)).status, 'expired');
  });
});

describe('Payment belongs to exactly one owner', () => {
  test('neither or both user/sale is rejected', async () => {
    const id = new (require('mongoose').Types.ObjectId)();
    await assert.rejects(Payment.create({ orderId: 'X1', amount: 1 }), /exactly one/);
    await assert.rejects(Payment.create({ orderId: 'X2', amount: 1, user: id, sale: id }), /exactly one/);
  });
});

describe('isValidDuration', () => {
  test('accepts months and days, rejects junk', () => {
    const { isValidDuration } = membershipState;
    for (const v of ['1', '12', '15d']) assert.ok(isValidDuration(v), v);
    for (const v of ['null', '', '0', 'abc', '1 month', null, undefined, 3]) assert.ok(!isValidDuration(v), String(v));
  });
});
