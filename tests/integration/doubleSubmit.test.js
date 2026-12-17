// Regression tests: concurrent / repeated payment and renewal requests must be
// applied exactly once. Run with: npm run test:integration
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { startDb, stopDb, clearDb, makeUser, callController, monthsBetween } = require('./setup');

let Payment, User, StoreSale, SalePayment, paymentService, userController;

before(async () => {
  await startDb();
  Payment = require('../../models/Payment');
  User = require('../../models/User');
  StoreSale = require('../../models/StoreSale');
  SalePayment = require('../../models/SalePayment');
  paymentService = require('../../services/paymentService');
  userController = require('../../controllers/userController');
});
after(stopDb);
beforeEach(clearDb);

const makePayment = (fields) => Payment.create({
  orderId: `ORD-${Math.random().toString(36).slice(2)}`,
  amount: 1000,
  status: 'created',
  ...fields
});

describe('markPaymentPaid', () => {
  test('two concurrent confirmations extend a renewal only once', async () => {
    const user = await makeUser();
    const originalEnd = user.endDate;
    const payment = await makePayment({ user: user._id, meta: { plan: '1month', isRenewal: true } });

    const results = await Promise.allSettled([
      paymentService.markPaymentPaid({ orderId: payment.orderId, transactionRef: 'TX1' }),
      paymentService.markPaymentPaid({ orderId: payment.orderId, transactionRef: 'TX2' })
    ]);
    assert.ok(results.every(r => r.status === 'fulfilled'), JSON.stringify(results.map(r => r.reason?.message)));

    const after = await User.findById(user._id);
    assert.equal(monthsBetween(originalEnd, after.endDate), 1, 'endDate must move forward exactly one month');
    assert.equal(after.renewalCount, 1);
    assert.equal(after.membershipHistory.filter(h => h.paymentStatus === 'confirmed').length, 1);
  });

  test('a repeated confirmation after success is a no-op', async () => {
    const user = await makeUser();
    const payment = await makePayment({ user: user._id, meta: { plan: '1month', isRenewal: true } });

    await paymentService.markPaymentPaid({ orderId: payment.orderId });
    const once = await User.findById(user._id);
    await paymentService.markPaymentPaid({ orderId: payment.orderId });
    const twice = await User.findById(user._id);

    assert.equal(twice.endDate.getTime(), once.endDate.getTime());
    assert.equal(twice.renewalCount, 1);
  });

  test('two concurrent confirmations credit a store sale only once', async () => {
    const sale = await StoreSale.create({
      items: [{ product: new (require('mongoose').Types.ObjectId)(), quantity: 1, priceAtSale: 500 }],
      totalAmount: 500,
      paidAmount: 0
    });
    const payment = await makePayment({ sale: sale._id, amount: 500, meta: { saleId: sale._id } });

    await Promise.all([
      paymentService.markPaymentPaid({ orderId: payment.orderId }),
      paymentService.markPaymentPaid({ orderId: payment.orderId })
    ]);

    const after = await StoreSale.findById(sale._id);
    assert.equal(after.paidAmount, 500);
    assert.equal(await SalePayment.countDocuments({ sale: sale._id }), 1);
  });

  test('markPaymentFailed never downgrades a paid payment', async () => {
    const user = await makeUser();
    const payment = await makePayment({ user: user._id, meta: { plan: '1month' } });
    await paymentService.markPaymentPaid({ orderId: payment.orderId });
    await paymentService.markPaymentFailed({ orderId: payment.orderId, reason: 'late' });
    assert.equal((await Payment.findById(payment._id)).status, 'paid');
  });
});

describe('adminRenewMembership', () => {
  const renew = (userId) => callController(userController.adminRenewMembership, {
    params: { userId: String(userId) },
    body: { plan: '1month', paymentMethod: 'cash' }
  });

  test('a concurrent double-click renews only once', async () => {
    const user = await makeUser();
    const [a, b] = await Promise.all([renew(user._id), renew(user._id)]);

    assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
    const after = await User.findById(user._id);
    assert.equal(after.renewalCount, 1);
    assert.equal(monthsBetween(user.endDate, after.endDate), 1);
  });

  test('an immediate sequential repeat is rejected', async () => {
    const user = await makeUser();
    const first = await renew(user._id);
    const second = await renew(user._id);
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 409);
    assert.equal((await User.findById(user._id)).renewalCount, 1);
  });
});

describe('approvePayment', () => {
  test('concurrent approvals apply a pending renewal once', async () => {
    const now = new Date();
    const user = await makeUser({
      paymentStatus: 'pending',
      pendingRenewal: {
        requestedPlan: '1month',
        requestedStartDate: now,
        calculatedEndDate: new Date(now.getTime() + 30 * 864e5),
        previousPlan: '1month',
        amount: 1000,
        paymentMethod: 'cash'
      },
      membershipHistory: [{ type: 'renewal', date: now, duration: '1', amount: 1000, paymentMode: 'cash', plan: '1month', paymentStatus: 'pending' }]
    });

    const approve = () => callController(userController.approvePayment, { params: { userId: String(user._id) } });
    const [a, b] = await Promise.all([approve(), approve()]);

    assert.ok([a.statusCode, b.statusCode].includes(200));
    const after = await User.findById(user._id);
    assert.equal(after.renewals.length, 1);
    assert.equal(after.renewalCount, 1);
    assert.equal(after.pendingRenewal?.requestedPlan, undefined);
  });
});

describe('renewMembership (member renewal link)', () => {
  test('a double-submitted link records one pending renewal', async () => {
    const user = await makeUser({ renewalTokenNonce: 'nonce-1' });
    const token = jwt.sign(
      { userId: String(user._id), nonce: 'nonce-1', typ: 'member_renewal' },
      process.env.RENEWAL_JWT_SECRET,
      { expiresIn: '1h' }
    );
    const submit = () => callController(userController.renewMembership, {
      params: { token },
      body: { plan: '1month', paymentMethod: 'cash' }
    });

    await Promise.all([submit(), submit()]);

    const after = await User.findById(user._id);
    assert.equal(after.membershipHistory.filter(h => h.paymentStatus === 'pending').length, 1);
  });
});

describe('notifications never break the request', () => {
  test('renewMembership succeeds even when email delivery fails', async () => {
    const emailService = require('../../services/emailService');
    const original = emailService.sendEmail;
    // NOTE: controllers destructure sendEmail, so this patch does not reach them;
    // the real sendEmail still fails here because tests have no SMTP credentials.
    emailService.sendEmail = async () => { throw new Error('SMTP down'); };
    try {
      const user = await makeUser({ renewalTokenNonce: 'nonce-2' });
      const token = jwt.sign(
        { userId: String(user._id), nonce: 'nonce-2', typ: 'member_renewal' },
        process.env.RENEWAL_JWT_SECRET,
        { expiresIn: '1h' }
      );
      const res = await callController(userController.renewMembership, {
        params: { token },
        body: { plan: '1month', paymentMethod: 'cash' }
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    } finally {
      emailService.sendEmail = original;
    }
  });
});
