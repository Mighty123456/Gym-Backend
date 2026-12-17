// READ-ONLY revenue reconciliation. Totals money straight from the database, using the same
// rules as the admin Revenue / Reports screens, so you can compare the two. Changes nothing.
//
//   node scripts/revenueCheck.js 2026        -> whole year, month by month
//   node scripts/revenueCheck.js 2026 11     -> November 2026 only (month 1-12)
//
// Rules (must match the client):
//  - Membership: membershipHistory entries with paymentStatus 'confirmed' (deleted members
//    included), dated by paidAt, else date. Calendar = IST.
//  - Store: cancelled orders skipped. Each SalePayment counted on its paymentDate; a sale
//    with no SalePayment records counts paidAmount on its createdAt.
//  - Expenses: by expense date (IST).
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const StoreSale = require('../models/StoreSale');
const SalePayment = require('../models/SalePayment');
const Expense = require('../models/Expense');

const IST_MS = 5.5 * 60 * 60 * 1000;
const istYM = (d) => {
  const t = new Date(d);
  if (isNaN(t.getTime())) return null;
  const s = new Date(t.getTime() + IST_MS);
  return { y: s.getUTCFullYear(), m: s.getUTCMonth() }; // m: 0-11
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const inr = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;

(async () => {
  const year = parseInt(process.argv[2], 10);
  const monthArg = process.argv[3] ? parseInt(process.argv[3], 10) : null;
  if (!year || (monthArg !== null && (monthArg < 1 || monthArg > 12))) {
    console.log('Usage: node scripts/revenueCheck.js <year> [month 1-12]');
    process.exit(1);
  }
  const wantMonth = monthArg === null ? null : monthArg - 1;
  const inPeriod = (ym) => ym && ym.y === year && (wantMonth === null || ym.m === wantMonth);

  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set (.env)');
  await mongoose.connect(process.env.MONGODB_URI);

  const rows = MONTHS.map(() => ({ memCash: 0, memOnline: 0, store: 0, exp: 0 }));
  const flags = { noPaidAt: 0, zeroAmount: [], pendingCount: 0, pendingAmount: 0, badDate: 0 };

  // ---- Membership ----
  const users = await User.find({ 'membershipHistory.0': { $exists: true } })
    .select('name phone isDeleted membershipHistory').lean();
  for (const u of users) {
    for (const h of u.membershipHistory || []) {
      const ym = istYM(h.paidAt || h.date);
      if (!ym) { flags.badDate++; continue; }
      if (!inPeriod(ym)) continue;
      if (h.paymentStatus === 'pending') {
        flags.pendingCount++; flags.pendingAmount += Number(h.amount) || 0;
        continue;
      }
      if (h.paymentStatus !== 'confirmed') continue;
      const amt = Number(h.amount) || 0;
      if (!h.paidAt) flags.noPaidAt++;
      if (amt <= 0) flags.zeroAmount.push(`${u.name} (${u.phone || '-'}) ${h.type} ${h.plan || ''}`);
      if (h.paymentMode === 'online') rows[ym.m].memOnline += amt;
      else rows[ym.m].memCash += amt;
    }
  }

  // ---- Store ----
  const sales = await StoreSale.find({ orderStatus: { $ne: 'cancelled' } })
    .select('paidAmount createdAt').lean();
  const payments = await SalePayment.find({}).select('sale amount paymentDate').lean();
  const paysBySale = new Map();
  for (const p of payments) {
    const k = String(p.sale);
    if (!paysBySale.has(k)) paysBySale.set(k, []);
    paysBySale.get(k).push(p);
  }
  for (const s of sales) {
    const pays = paysBySale.get(String(s._id));
    const receipts = pays && pays.length
      ? pays.map((p) => ({ amount: Number(p.amount) || 0, date: p.paymentDate }))
      : ((s.paidAmount || 0) > 0 ? [{ amount: s.paidAmount, date: s.createdAt }] : []);
    for (const r of receipts) {
      const ym = istYM(r.date);
      if (inPeriod(ym)) rows[ym.m].store += r.amount;
    }
  }

  // ---- Expenses ----
  const expenses = await Expense.find({}).select('amount date').lean();
  for (const e of expenses) {
    const ym = istYM(e.date);
    if (inPeriod(ym)) rows[ym.m].exp += Number(e.amount) || 0;
  }

  // ---- Print ----
  const months = wantMonth === null ? MONTHS.map((_, i) => i) : [wantMonth];
  const T = { memCash: 0, memOnline: 0, store: 0, exp: 0 };
  const table = months.map((m) => {
    const r = rows[m];
    Object.keys(T).forEach((k) => { T[k] += r[k]; });
    const mem = r.memCash + r.memOnline;
    return {
      Month: `${MONTHS[m]} ${year}`,
      'Membership': inr(mem), 'Cash': inr(r.memCash), 'Online': inr(r.memOnline),
      'Store': inr(r.store), 'Revenue': inr(mem + r.store),
      'Expenses': inr(r.exp), 'Profit': inr(mem + r.store - r.exp)
    };
  });
  console.log(`\nRevenue check — ${wantMonth === null ? year : `${MONTHS[wantMonth]} ${year}`} (IST)\n`);
  console.table(table);
  const memT = T.memCash + T.memOnline;
  console.log('TOTAL');
  console.log(`  Membership revenue : ${inr(memT)}  (cash ${inr(T.memCash)}, online ${inr(T.memOnline)})`);
  console.log(`  Store revenue      : ${inr(T.store)}`);
  console.log(`  Total revenue      : ${inr(memT + T.store)}`);
  console.log(`  Expenses           : ${inr(T.exp)}`);
  console.log(`  Profit             : ${inr(memT + T.store - T.exp)}`);

  console.log('\nData notes (not counted / may shift totals):');
  console.log(`  Pending (unapproved) membership payments: ${flags.pendingCount} totalling ${inr(flags.pendingAmount)}`);
  console.log(`  Confirmed entries with no paidAt (dated by entry/start date): ${flags.noPaidAt}`);
  console.log(`  Entries with an unreadable date (skipped): ${flags.badDate}`);
  console.log(`  Confirmed entries with ₹0 amount: ${flags.zeroAmount.length}`);
  flags.zeroAmount.slice(0, 20).forEach((s) => console.log(`    - ${s}`));
  if (flags.zeroAmount.length > 20) console.log(`    … and ${flags.zeroAmount.length - 20} more`);

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error('Revenue check failed:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
