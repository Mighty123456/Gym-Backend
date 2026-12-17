// Shared harness for integration tests: an in-memory MongoDB *replica set*
// (required for multi-document transactions) plus small fixtures/helpers.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.RENEWAL_JWT_SECRET = process.env.RENEWAL_JWT_SECRET || 'test-renewal-secret';
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet;

const startDb = async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await mongoose.connect(replSet.getUri());
  // Register every model first, then build their indexes (unique constraints),
  // so tests run against the same constraints as production.
  const modelsDir = require('path').join(__dirname, '../../models');
  require('fs').readdirSync(modelsDir).filter(f => f.endsWith('.js')).forEach(f => require(require('path').join(modelsDir, f)));
  await Promise.all(Object.values(mongoose.models).map(m => m.syncIndexes()));
};

const stopDb = async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
};

const clearDb = async () => {
  const { collections } = mongoose.connection;
  await Promise.all(Object.values(collections).map(c => c.deleteMany({})));
};

let seq = 0;
const makeUser = (overrides = {}) => {
  const User = require('../../models/User');
  seq += 1;
  const start = new Date();
  const end = new Date(start.getTime() + 10 * 24 * 60 * 60 * 1000); // active, 10 days left
  return User.create({
    name: `Test Member ${seq}`,
    email: `member${seq}-${Date.now()}@example.test`,
    phone: `90000${String(seq).padStart(5, '0')}`,
    gender: 'Male',
    address: 'Test address',
    plan: '1month',
    originalJoinDate: start,
    startDate: start,
    endDate: end,
    paymentMethod: 'cash',
    paymentStatus: 'confirmed',
    ...overrides
  });
};

// Minimal Express-like response recorder for calling controllers directly
const mockRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.send = res.json;
  return res;
};

const callController = async (handler, req) => {
  const res = mockRes();
  await handler({ params: {}, body: {}, query: {}, headers: {}, user: { id: 'admin', role: 'admin' }, ...req }, res, () => {});
  return res;
};

const monthsBetween = (a, b) =>
  (new Date(b).getFullYear() - new Date(a).getFullYear()) * 12 + (new Date(b).getMonth() - new Date(a).getMonth());

module.exports = { startDb, stopDb, clearDb, makeUser, callController, monthsBetween };
