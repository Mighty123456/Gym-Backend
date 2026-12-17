/**
 * Single source of truth for per-gym branding on the backend.
 * Priority: Admin Settings (DB) → environment variables → neutral defaults.
 * Reuses the 5-minute settings cache in utils/formatters (cleared on settings update).
 */
const { getSettings } = require('./formatters');

const pick = (...vals) => {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
};

const getBranding = async () => {
  let s = null;
  try {
    s = await getSettings();
  } catch (e) {
    console.warn('branding: could not load settings, using env defaults:', e.message);
  }
  const g = (s && s.gymInfo) || {};
  const footer = g.footer || {};
  const pay = (s && s.paymentSettings) || {};

  const name = pick(g.name, process.env.GYM_NAME, 'Gym');
  return {
    name,
    shortName: pick(g.shortName, process.env.GYM_SHORT_NAME, name).toUpperCase(),
    tagline: pick(g.tagline, process.env.GYM_TAGLINE),
    city: pick(g.city, process.env.GYM_CITY),
    address: pick(g.address, process.env.GYM_ADDRESS),
    phone: pick(g.phone, footer.contactPhone, process.env.GYM_PHONE),
    email: pick(g.email, footer.contactEmail, process.env.GYM_EMAIL, process.env.EMAIL_USER),
    website: pick(g.website, process.env.FRONTEND_URL),
    logoUrl: pick(g.logoUrl, process.env.GYM_LOGO_URL),
    upiVpa: pick(pay.upiVpa, process.env.UPI_VPA),
    upiPayeeName: pick(pay.upiPayeeName, process.env.UPI_PAYEE_NAME, name)
  };
};

// Fill {{GYM_*}} placeholders used in email / WhatsApp templates
const fillBrandTokens = (str, brand) => {
  if (typeof str !== 'string') return str;
  return str
    .replace(/\{\{GYM_NAME_UPPER\}\}/g, brand.name.toUpperCase())
    .replace(/\{\{GYM_NAME\}\}/g, brand.name)
    .replace(/\{\{GYM_ADDRESS\}\}/g, brand.address || '')
    .replace(/\{\{GYM_PHONE\}\}/g, brand.phone || '')
    .replace(/\{\{GYM_EMAIL\}\}/g, brand.email || '');
};

module.exports = { getBranding, fillBrandTokens };
