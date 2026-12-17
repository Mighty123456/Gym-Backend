#!/usr/bin/env node
// Vendor tool: manage a client gym's software subscription.
//   node scripts/billing.js <backend-url> status
//   node scripts/billing.js <backend-url> extend 30          (adds days from today or current expiry)
//   node scripts/billing.js <backend-url> set 2027-03-31     (exact expiry date)
//   node scripts/billing.js <backend-url> suspend | resume
// Key: BILLING_VENDOR_KEY env var (same value as on that gym's server).
const [, , base, cmd, arg] = process.argv;
const key = process.env.BILLING_VENDOR_KEY;
if (!base || !cmd || !key) {
  console.log('Usage: BILLING_VENDOR_KEY=... node scripts/billing.js <backend-url> status|extend <days>|set <YYYY-MM-DD>|suspend|resume');
  process.exit(1);
}
const body = { extend: { extendDays: Number(arg) }, set: { expiryDate: arg }, suspend: { status: 'inactive' }, resume: { status: 'active' } }[cmd];
if (cmd !== 'status' && !body) { console.error('Unknown command:', cmd); process.exit(1); }
fetch(`${base.replace(/\/+$/, '')}/api/billing/vendor`, {
  method: cmd === 'status' ? 'GET' : 'POST',
  headers: { 'x-billing-key': key, 'Content-Type': 'application/json' },
  body: cmd === 'status' ? undefined : JSON.stringify(body),
}).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(r.status, j.message || j); process.exit(1); }
  const st = j.state || {};
  console.log(`Gym: ${j.gym || '-'}\nExpiry: ${j.subscription?.expiryDate}\nStatus: ${j.subscription?.status}\nState now: ${st.state}${st.daysLeft != null ? ` (${st.daysLeft} days)` : ''}${st.enforced ? '' : '  [BILLING_ENFORCED is off]'}`);
}).catch((e) => { console.error('Request failed:', e.message); process.exit(1); });
