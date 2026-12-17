const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startDb, stopDb, clearDb, makeUser, callController } = require('./setup');

let attendance;
before(async () => {
  await startDb();
  attendance = require('../../controllers/attendanceController');
});
after(stopDb);
beforeEach(clearDb);

const PHOTO = 'https://example.test/face.jpg';
const checkIn = (identifier) => callController(attendance.publicCheckIn, { body: { identifier }, user: undefined });

describe('phone-suffix check-in cascade', () => {
  test('unique last 4 digits checks the member in', async () => {
    const u = await makeUser({ phone: '9876543210', photo: PHOTO });
    const res = await checkIn('3210');
    assert.ok([200, 201].includes(res.statusCode), JSON.stringify(res.body));
    assert.equal(String(res.body.user.id), String(u._id));
  });

  test('shared last 4 -> asks for 5; last 5 resolves the right member', async () => {
    await makeUser({ phone: '9876543210', photo: PHOTO });
    const b = await makeUser({ phone: '9876553210', photo: PHOTO });

    const first = await checkIn('3210');
    assert.equal(first.statusCode, 409);
    assert.equal(first.body.requiredLength, 5);
    // A collision must punch NOBODY — not either of the matching members
    const Attendance = require('../../models/Attendance');
    assert.equal(await Attendance.countDocuments({}), 0, 'collision must not create any attendance');

    const second = await checkIn('53210');
    assert.ok([200, 201].includes(second.statusCode), JSON.stringify(second.body));
    assert.equal(String(second.body.user.id), String(b._id));
    // Exactly one punch, and it belongs to the member who typed 5 digits
    const punches = await Attendance.find({}).lean();
    assert.equal(punches.length, 1);
    assert.equal(String(punches[0].userId), String(b._id));
  });

  test('shared last 5 -> asks for 6, then 10', async () => {
    await makeUser({ phone: '9876543210', photo: PHOTO });
    await makeUser({ phone: '9871543210', photo: PHOTO });
    assert.equal((await checkIn('43210')).body.requiredLength, 6);
    await makeUser({ phone: '9811543210', photo: PHOTO });
    assert.equal((await checkIn('543210')).body.requiredLength, 10);
    assert.equal(await require('../../models/Attendance').countDocuments({}), 0, 'no punch at any collision step');
  });

  test('matches stored numbers with spaces / +91', async () => {
    const u = await makeUser({ phone: '+91 98765 43210', photo: PHOTO });
    for (const id of ['3210', '9876543210']) {
      const res = await checkIn(id);
      assert.ok([200, 201].includes(res.statusCode), `${id}: ${JSON.stringify(res.body)}`);
      assert.equal(String(res.body.user.id), String(u._id));
    }
  });

  test('deleted members never cause a collision', async () => {
    await makeUser({ phone: '9876543210', photo: PHOTO, isDeleted: true });
    const u = await makeUser({ phone: '9876553210', photo: PHOTO });
    const res = await checkIn('3210');
    assert.ok([200, 201].includes(res.statusCode), JSON.stringify(res.body));
    assert.equal(String(res.body.user.id), String(u._id));
  });
});
