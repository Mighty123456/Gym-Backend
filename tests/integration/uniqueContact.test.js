const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startDb, stopDb, clearDb, makeUser, callController } = require('./setup');

let User, userController;
before(async () => {
  await startDb();
  User = require('../../models/User');
  userController = require('../../controllers/userController');
});
after(stopDb);
beforeEach(clearDb);

const update = (id, body) => callController(userController.updateUser, { params: { id: String(id) }, body });
const adminCreate = (body) => callController(userController.adminCreateMember, {
  body: { name: 'New Person', gender: 'Male', address: 'x', plan: '1month', paymentMethod: 'cash', startDate: '2026-11-01', ...body }
});

describe('no two members share an email or phone', () => {
  test('edit: phone already used by another member -> 400 with a clear message', async () => {
    await makeUser({ phone: '9876543210' });
    const b = await makeUser({ phone: '9000000001' });
    const res = await update(b._id, { phone: '9876543210' });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.match(res.body.message, /phone/i);
  });

  test('edit: same number written with +91 / spaces is still a duplicate', async () => {
    await makeUser({ phone: '9876543210' });
    const b = await makeUser({ phone: '9000000001' });
    const res = await update(b._id, { phone: '+91 98765 43210' });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal((await User.findById(b._id)).phone, '9000000001');
  });

  test('edit: phone is stored as plain 10 digits', async () => {
    const b = await makeUser({ phone: '9000000001' });
    const res = await update(b._id, { phone: '+91 98765-43210' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal((await User.findById(b._id)).phone, '9876543210');
  });

  test('edit: invalid phone is rejected', async () => {
    const b = await makeUser({ phone: '9000000001' });
    assert.equal((await update(b._id, { phone: '12345' })).statusCode, 400);
  });

  test('edit: email used by another member (any case / spaces) -> 400', async () => {
    await makeUser({ email: 'taken@example.test' });
    const b = await makeUser();
    for (const email of ['taken@example.test', '  TAKEN@Example.test ']) {
      const res = await update(b._id, { email });
      assert.equal(res.statusCode, 400, `${email}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.message, /email/i);
    }
  });

  test('edit: keeping your own email/phone is fine', async () => {
    const a = await makeUser({ phone: '9876543210', email: 'me@example.test' });
    const res = await update(a._id, { phone: '9876543210', email: 'ME@example.test', name: 'Renamed' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  });

  test('admin add member: duplicate phone (any format) or email -> 400', async () => {
    await makeUser({ phone: '9876543210', email: 'taken@example.test' });
    const p = await adminCreate({ email: 'fresh@example.test', phone: '9876543210' });
    assert.equal(p.statusCode, 400, JSON.stringify(p.body));
    const e = await adminCreate({ email: ' Taken@Example.test', phone: '9111111111' });
    assert.equal(e.statusCode, 400, JSON.stringify(e.body));
    assert.equal(await User.countDocuments({}), 1);
  });
});
