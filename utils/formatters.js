const Settings = require('../models/Settings');

// Cache for settings to avoid frequent database queries
let settingsCache = null;
let cacheTimestamp = null;
const CACHE_DURATION = 5 * 60 * 1000; // 5 minutes

// Refresh settings cache
const refreshSettingsCache = async () => {
  try {
    const settings = await Settings.getSettings();
    settingsCache = settings;
    cacheTimestamp = Date.now();
    return settings;
  } catch (error) {
    console.error('Error refreshing settings cache:', error);
    // Return default prices if database fails
    return {
      planPricing: {
        '1month': 1500,
        '2month': 2500,
        '3month': 3500,
        '6month': 5000,
        'yearly': 8000
      }
    };
  }
};

// Get settings (with caching)
const getSettings = async () => {
  const now = Date.now();
  if (!settingsCache || !cacheTimestamp || (now - cacheTimestamp) > CACHE_DURATION) {
    await refreshSettingsCache();
  }
  return settingsCache;
};

const formatIndianPrice = (amount) => {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0
  }).format(amount);
};

// Synchronous version (uses cache or defaults)
const getPlanAmount = (plan) => {
  // Use cached settings if available
  if (settingsCache && settingsCache.planPricing) {
    const pricing = settingsCache.planPricing;
    const price = typeof pricing.get === 'function' ? pricing.get(plan) : pricing[plan];
    if (price !== undefined && price !== null) return Number(price);
  }

  // Fallback to default prices
  const defaultPrices = {
    '1month': 1500,
    '2month': 2500,
    '3month': 3500,
    '6month': 5000,
    'yearly': 8000
  };
  return defaultPrices[plan] || 0;
};

// Async version (fetches from database if needed)
const getPlanAmountAsync = async (plan) => {
  const settings = await getSettings();
  if (settings && settings.planPricing) {
    const pricing = settings.planPricing;
    const price = typeof pricing.get === 'function' ? pricing.get(plan) : pricing[plan];
    if (price !== undefined && price !== null) return Number(price);
  }
  return getPlanAmount(plan);
};

const getPlanDisplayName = (plan) => {
  if (!plan) return 'Membership Plan';
  const planNames = {
    '1month': '1 Month',
    '2month': '2 Months',
    '3month': '3 Months',
    '6month': '6 Months',
    'yearly': '1 Year'
  };
  if (planNames[plan]) return planNames[plan];

  const clean = String(plan).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (/^1(month|mo|m|months)?(plan)?$/.test(clean) && !clean.startsWith('12')) return '1 Month';
  if (/^2(month|mo|m|months)?(plan)?$/.test(clean)) return '2 Months';
  if (/^3(month|mo|m|months)?(plan)?$/.test(clean)) return '3 Months';
  if (/^6(month|mo|m|months)?(plan)?$/.test(clean)) return '6 Months';
  if (/^(yearly|1year|1yr|12month|12months|year|annual|1y)(plan)?$/.test(clean)) return '1 Year';

  const norm = String(plan).trim();
  return norm.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
};

// Safely add months to a date without day-overflow bugs (e.g. Jan 31 + 1 month => Feb 28/29, not Mar 3)
const addMonthsToDate = (dateInput, monthsToAdd) => {
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return new Date();
  
  const currentDay = d.getDate();
  d.setMonth(d.getMonth() + monthsToAdd);
  
  // If the day changed due to month rollover (e.g., Feb has 28 days), set to last day of intended month
  if (d.getDate() !== currentDay) {
    d.setDate(0);
  }
  return d;
};

// Known valid plans and their canonical duration in months
const KNOWN_PLAN_DURATIONS = {
  '1month': 1,
  '2month': 2,
  '3month': 3,
  '6month': 6,
  'yearly': 12,
  '1year': 12,
  'annual': 12,
  'year': 12,
  '1y': 12,
  '12month': 12
};

// Dynamic helper to extract duration in months from any plan key/string
const parsePlanMonths = (plan) => {
  if (!plan) return null;
  // Normalize separators: admin-created keys look like "4_months", "1_year_plan", "3-month"
  const norm = String(plan)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')   // trim first: "2 Month Plan " was saved as "2_month_plan_"
    .replace(/_?plan$/, '')
    .replace(/^_+|_+$/g, '');
  
  // Specific mappings for common naming conventions
  if (norm === '1month' || norm === '1_month' || norm === '1months') return 1;
  if (norm === '2month' || norm === '2_month' || norm === '2months' || norm === '2_months') return 2;
  if (norm === '3month' || norm === '3_month' || norm === '3months' || norm === '3_months') return 3;
  if (norm === '6month' || norm === '6_month' || norm === '6months' || norm === '6_months') return 6;
  if (norm === 'yearly' || norm === 'annual' || norm === 'year' || norm === '1year' || norm === '1y' || norm === '1_year' || norm === '12month' || norm === '12months') return 12;

  // Explicit check: reject "days" like "15days" from matching as months
  if (/days?/.test(norm)) {
    return null;
  }

  const ym = norm.match(/^(\d+)_?(?:years?|yrs?|y)$/);
  if (ym && parseInt(ym[1], 10) > 0) return parseInt(ym[1], 10) * 12;

  const mm = norm.match(/^(\d+)_?(?:months?|mos?|m)$/);
  if (mm && parseInt(mm[1], 10) > 0) return parseInt(mm[1], 10);

  return null;
};

// Extract duration in days for day-based plans (e.g. "15_days", "7d")
const parsePlanDays = (plan) => {
  if (!plan) return null;
  const norm = String(plan)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_?plan$/, '')
    .replace(/^_+|_+$/g, '');
  const dm = norm.match(/^(\d+)_?(?:days?|d)$/);
  if (dm && parseInt(dm[1], 10) > 0) return parseInt(dm[1], 10);
  return null;
};

// Calculate endDate from startDate for any plan (days, months, or 1-month fallback)
const addPlanDurationToDate = (startDate, plan) => {
  const days = parsePlanDays(plan);
  if (days !== null) {
    const d = new Date(startDate);
    d.setDate(d.getDate() + days);
    return d;
  }
  const months = parsePlanMonths(plan) ?? 1;
  return addMonthsToDate(startDate, months);
};

// Value for membershipHistory.duration: months as "1".."12", day plans as "15d".
// null for a plan with no recognisable duration (callers must reject those).
const planDurationLabel = (plan) => {
  const days = parsePlanDays(plan);
  if (days !== null) return `${days}d`;
  const months = parsePlanMonths(plan);
  return months ? String(months) : null;
};

// A plan a member may buy: it has a price in Settings and a recognisable duration
const isPurchasablePlanAsync = async (plan) => {
  if (!isValidPlan(plan) || !planDurationLabel(plan)) return false;
  const settings = await getSettings();
  const pricing = settings && settings.planPricing;
  if (!pricing) return false;
  const price = typeof pricing.get === 'function' ? pricing.get(plan) : pricing[plan];
  return Number(price) > 0;
};

// Check if a plan is known/valid (allows any custom dynamic plan key)
const isValidPlan = (plan) => {
  return typeof plan === 'string' && plan.trim().length > 0;
};

// Clear cache (useful when settings are updated)
const clearSettingsCache = () => {
  settingsCache = null;
  cacheTimestamp = null;
};

// Single source of truth for "is this offer currently usable" (pricing + public listing)
const isOfferLive = (offer, now = new Date()) => {
  if (!offer || !offer.isActive) return false;
  if (offer.validUntil && new Date(offer.validUntil) < now) return false;
  return true;
};

// Helper to calculate discounted price for a plan given active offers
const calculateDiscountedPrice = async (planKey) => {
  const basePrice = await getPlanAmountAsync(planKey);
  const settings = await getSettings();
  if (!settings || !Array.isArray(settings.offers)) {
    return { finalPrice: basePrice, discount: 0, appliedOffer: null };
  }

  const now = new Date();
  const activeOffer = settings.offers.find(offer => {
    if (!isOfferLive(offer, now)) return false;
    if (Array.isArray(offer.applicablePlans) && offer.applicablePlans.length > 0) {
      return offer.applicablePlans.includes(planKey);
    }
    return true;
  });

  if (!activeOffer) {
    return { finalPrice: basePrice, discount: 0, appliedOffer: null };
  }

  let discount = 0;
  if (activeOffer.discountType === 'percentage') {
    discount = Math.round((basePrice * (activeOffer.discountValue || 0)) / 100);
  } else {
    discount = activeOffer.discountValue || 0;
  }

  const finalPrice = Math.max(0, basePrice - discount);
  return {
    finalPrice,
    discount,
    appliedOffer: {
      name: activeOffer.name,
      description: activeOffer.description,
      discountType: activeOffer.discountType,
      discountValue: activeOffer.discountValue
    }
  };
};

// ---- India-time (IST) calendar helpers ----
// The server may run in UTC; the gym's "day" starts at midnight IST, not 05:30 IST.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const istDayNumber = (date) => Math.floor((new Date(date).getTime() + IST_OFFSET_MS) / DAY_MS);

/** Date object for 00:00 IST today (as an absolute instant) */
const istStartOfToday = () => new Date(istDayNumber(Date.now()) * DAY_MS - IST_OFFSET_MS);

/**
 * subscriptionStatus derived from the end date, in one place. A frozen member stays
 * 'frozen' (editing dates or receiving a payment must not silently unfreeze them).
 * Payment state is tracked separately in paymentStatus, matching public registration.
 */
const computeSubscriptionStatus = (endDate, { isFrozen = false } = {}) => {
  if (isFrozen) return 'frozen';
  const end = new Date(endDate);
  return !isNaN(end.getTime()) && end >= istStartOfToday() ? 'active' : 'expired';
};

/**
 * Absolute instants bounding an IST calendar month (month0: 0 = Jan) / year.
 * end is the last millisecond (…23:59:59.999 IST), so use $lte.
 */
const istMonthRange = (year, month0) => ({
  start: new Date(Date.UTC(year, month0, 1) - IST_OFFSET_MS),
  end: new Date(Date.UTC(year, month0 + 1, 1) - IST_OFFSET_MS - 1)
});
const istYearRange = (year) => ({
  start: new Date(Date.UTC(year, 0, 1) - IST_OFFSET_MS),
  end: new Date(Date.UTC(year + 1, 0, 1) - IST_OFFSET_MS - 1)
});

/** Whole IST calendar days between two instants (same day = 0) */
const istDaysBetween = (from, to) => istDayNumber(to) - istDayNumber(from);

/** Whole IST calendar days from today until endDate (0 = ends today, negative = expired) */
const istDaysLeft = (endDate) => {
  const end = new Date(endDate);
  if (isNaN(end.getTime())) return -1;
  return istDayNumber(end) - istDayNumber(Date.now());
};

// 'YYYY-MM-DD' for the given instant in IST (attendance `date` keys use this)
const istDateString = (d = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date(d));

// 'hh:mm am' in IST — servers run in UTC, so never format times without the zone
const istTimeString = (d) => new Date(d).toLocaleTimeString('en-IN', {
  hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata'
});

// Show only the last 4 digits, whatever the stored format ("98765 43210", "+91...")
const maskPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits ? `******${digits.slice(-4)}` : '';
};

module.exports = {
  istMonthRange,
  istYearRange,
  computeSubscriptionStatus,
  istDaysBetween,
  isOfferLive,
  istStartOfToday,
  istDaysLeft,
  istDateString,
  istTimeString,
  maskPhone,
  formatIndianPrice,
  getPlanAmount,
  getPlanAmountAsync,
  calculateDiscountedPrice,
  getPlanDisplayName,
  parsePlanMonths,
  parsePlanDays,
  addMonthsToDate,
  addPlanDurationToDate,
  planDurationLabel,
  isPurchasablePlanAsync,
  isValidPlan,
  getSettings,
  clearSettingsCache,
  refreshSettingsCache
}; 