// READ-ONLY: lists members who share an email or phone number once formatting
// is ignored ("+91 98765 43210" == "9876543210", "A@x.com " == "a@x.com"),
// plus phones that aren't valid 10-digit numbers. Changes nothing.
//   node scripts/findDuplicateContacts.js
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const { normalizePhone, normalizeEmail } = require('../utils/contact');

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const users = await User.find({}).select('name email phone isDeleted').lean();

  const group = (keyFn) => {
    const map = new Map();
    for (const u of users) {
      const k = keyFn(u);
      if (!k) continue;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push({ id: String(u._id), name: u.name, stored: keyFn === byPhone ? u.phone : u.email, deleted: Boolean(u.isDeleted) });
    }
    return [...map.entries()].filter(([, v]) => v.length > 1);
  };
  const byPhone = (u) => normalizePhone(u.phone);
  const byEmail = (u) => normalizeEmail(u.email) || (u.email || '').trim().toLowerCase() || null;

  const phoneDupes = group(byPhone);
  const emailDupes = group(byEmail);
  const badPhones = users.filter(u => u.phone && !normalizePhone(u.phone)).map(u => ({ id: String(u._id), name: u.name, phone: u.phone }));
  const unnormalized = users.filter(u => u.phone && normalizePhone(u.phone) && normalizePhone(u.phone) !== u.phone).length;

  console.log(JSON.stringify({
    totalMembers: users.length,
    duplicatePhones: phoneDupes.map(([phone, members]) => ({ phone, members })),
    duplicateEmails: emailDupes.map(([email, members]) => ({ email, members })),
    invalidPhones: badPhones,
    phonesStoredWithFormatting: unnormalized
  }, null, 2));
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
