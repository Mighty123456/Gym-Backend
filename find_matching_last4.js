require('dotenv').config();
const connectDB = require('./config/db');
const User = require('./models/User');

async function run() {
  await connectDB();
  const users = await User.find({ isDeleted: { $ne: true }, phone: { $exists: true, $ne: '' } })
    .select('name phone email plan')
    .lean();

  const map = {};
  users.forEach(u => {
    const clean = (u.phone || '').trim().replace(/\D/g, '');
    if (clean.length >= 4) {
      const last4 = clean.slice(-4);
      if (!map[last4]) map[last4] = [];
      map[last4].push({
        id: u._id,
        name: u.name,
        phone: u.phone,
        last4: clean.slice(-4),
        last5: clean.length >= 5 ? clean.slice(-5) : 'N/A',
        last6: clean.length >= 6 ? clean.slice(-6) : 'N/A'
      });
    }
  });

  const duplicates = Object.entries(map).filter(([k, v]) => v.length > 1);
  console.log('--- DUPLICATE_RESULT_START ---');
  console.log(JSON.stringify({
    totalUsers: users.length,
    duplicateGroupsCount: duplicates.length,
    duplicates
  }, null, 2));
  console.log('--- DUPLICATE_RESULT_END ---');
  process.exit(0);
}
run().catch(err => { console.error('Error:', err); process.exit(1); });

