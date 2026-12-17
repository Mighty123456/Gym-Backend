// One canonical form for member contact details, so the unique indexes on
// email/phone actually catch duplicates ("+91 98765 43210" == "9876543210").

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Returns a 10-digit Indian mobile number, or null if it can't be one. */
const normalizePhone = (raw) => {
  if (raw === undefined || raw === null) return null;
  let digits = String(raw).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^\d{10}$/.test(digits) ? digits : null;
};

/** Returns a trimmed, lower-cased email, or null if it isn't a valid address. */
const normalizeEmail = (raw) => {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
};

/**
 * Finds another (non-self) member already using this email or phone.
 * Deleted members are included: the database unique index still holds their values.
 * Returns 'email' | 'phone' | null.
 */
const findContactConflict = async (User, { email, phone, excludeId }) => {
  const or = [];
  if (email) or.push({ email });
  if (phone) or.push({ phone });
  if (!or.length) return null;
  const query = { $or: or };
  if (excludeId) query._id = { $ne: excludeId };
  const other = await User.findOne(query).select('email phone isDeleted').lean();
  if (!other) return null;
  return { field: email && other.email === email ? 'email' : 'phone', isDeleted: Boolean(other.isDeleted) };
};

const conflictMessage = ({ field, isDeleted }) => {
  const label = field === 'email' ? 'email address' : 'phone number';
  return isDeleted
    ? `This ${label} belongs to a deleted member. Restore that member or use a different ${label}.`
    : `This ${label} is already registered to another member.`;
};

module.exports = { normalizePhone, normalizeEmail, findContactConflict, conflictMessage };
