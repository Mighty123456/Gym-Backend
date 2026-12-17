const mongoose = require('mongoose');
require('dotenv').config();
const User = require('./models/User');

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(uri);
  const users = await User.find({ isDeleted: { $ne: true }, phone: { $exists: true, $ne: '' } }).select('name phone email plan');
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
  console.log('TOTAL_MEMBERS:', users.length);
  console.log('DUPLICATE_GROUPS_COUNT:', duplicates.length);
  console.log('DUPLICATE_GROUPS:', JSON.stringify(duplicates, null, 2));
  process.exit(0);
}
run().catch(err => { console.error(err); process.exit(1); });

