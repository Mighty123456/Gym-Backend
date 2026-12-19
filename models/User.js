const mongoose = require('mongoose');
const validator = require('validator');
const { isValidDuration, checkMembership } = require('../utils/membershipState');

const UserSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please provide a name'],
    trim: true
  },
  email: {
    type: String,
    required: [true, 'Please provide an email'],
    unique: true,
    lowercase: true,
    trim: true
  },
  // Trainer (Admin account with role 'trainer') responsible for this member, if any.
  assignedTrainer: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null, index: true },
  phone: {
    type: String,
    required: false,
    trim: true
  },
  gender: {
    type: String,
    enum: ['Male', 'Female', 'Other'],
    required: [true, 'Please provide a gender']
  },
  dob: {
    type: Date,
    default: null
  },
  heightCm: {
    type: Number,
    min: 80,
    max: 260,
    default: null
  },
  age: {
    type: Number,
    min: 10,
    max: 110,
    default: null
  },
  fitnessGoal: {
    type: String,
    enum: ['fat_loss', 'muscle_gain', 'maintain'],
    default: 'maintain'
  },
  address: {
    type: String,
    required: [true, 'Please provide an address'],
    trim: true
  },
  photo: {
    type: String,
    default: ''
  },
  pin: {
    type: String,
    trim: true,
    index: true,
    sparse: true
  },
  hasCustomPin: {
    type: Boolean,
    default: false
  },
  // WebAuthn / Passkey fingerprint credential (1 member = 1 bound device)
  passkeyCredential: {
    credentialID: { type: String, default: null, select: false },
    publicKey: { type: String, default: null, select: false },
    counter: { type: Number, default: 0, select: false },
    transports: { type: [String], default: [], select: false },
    registeredAt: { type: Date, default: null },
    deviceLabel: { type: String, default: '' }
  },
  passkeyChallenge: {
    type: String,
    default: null,
    select: false
  },
  passkeyChallengeAt: {
    type: Date,
    default: null,
    select: false
  },
  plan: {
    type: String,
    required: [true, 'Please select a plan']
  },
  originalJoinDate: {
    type: Date,
    required: [true, 'Please provide the original joining date']
  },
  startDate: {
    type: Date,
    required: [true, 'Please provide the current subscription start date']
  },
  endDate: {
    type: Date,
    required: [true, 'Please provide an end date']
  },
  paymentMethod: {
    type: String,
    enum: ['cash', 'online'],
    required: true
  },
  paymentStatus: {
    type: String,
    enum: ['pending', 'confirmed'],
    default: 'pending'
  },
  subscriptionStatus: {
    type: String,
    enum: ['active', 'expired', 'pending', 'frozen'],
    default: 'active'
  },
  isFrozen: {
    type: Boolean,
    default: false
  },
  freezeReason: {
    type: String
  },
  frozenAt: {
    type: Date
  },
  freezeHistory: [{
    frozenAt: { type: Date, required: true },
    resumedAt: { type: Date },
    daysFrozen: { type: Number, default: 0 },
    reason: { type: String },
    originalEndDate: { type: Date },
    newEndDate: { type: Date }
  }],
  membershipHistory: [{
    type: {
      type: String,
      enum: ['join', 'renewal'],
      required: true
    },
    date: {
      type: Date,
      required: true
    },
    // Months ("1".."12") or days ("15d"). New entries must be valid; old entries saved as
    // "null" are tolerated until the data-health repair rewrites them.
    duration: {
      type: String,
      required: true,
      validate: {
        validator: function (v) { return isValidDuration(v) || !this.isNew; },
        message: 'duration must be months (e.g. "3") or days (e.g. "15d")'
      }
    },
    amount: {
      type: Number,
      required: true
    },
    paymentMode: {
      type: String,
      enum: ['cash', 'online'],
      required: true
    },
    plan: {
      type: String,
      required: true
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'confirmed'],
      default: 'pending'
    },
    transactionId: String,
    // When the money was actually collected. Revenue charts bucket by this
    // (falls back to `date`, which for renewals is the plan START date).
    paidAt: Date,
    notes: String,
    // The offer that produced a discounted amount (snapshot at the time of the price lock).
    // Without this path Mongoose silently dropped the offer the controllers saved.
    offer: {
      name: String,
      description: String,
      discountType: { type: String },
      discountValue: Number
    }
  }],
  // (subscriptionHistory removed: it was never written. Old data, if any, stays in MongoDB.)
  renewals: [
    {
      plan: { type: String, required: true },
      startDate: { type: Date, required: true },
      endDate: { type: Date, required: true },
      paymentMethod: { type: String, required: true },
      renewedAt: { type: Date, default: Date.now },
      previousPlan: { type: String, required: true },
      previousAmount: { type: Number, required: true },
      newAmount: { type: Number, required: true }
    }
  ],
  renewalCount: {
    type: Number,
    default: 0
  },
  isDeleted: {
    type: Boolean,
    default: false
  },
  deletedAt: {
    type: Date,
    default: null
  },
  excludeFromRevenue: {
    type: Boolean,
    default: false
  },
  pendingPhoto: {
    type: String,
    default: null
  },
  isProteinUser: {
    type: Boolean,
    default: false
  },
  renewalTokenNonce: {
    type: String,
    default: null
  },
  pendingRenewal: {
    requestedPlan: String,
    requestedStartDate: Date,
    calculatedEndDate: Date,
    previousPlan: String,
    previousEndDate: Date,
    amount: Number,
    paymentMethod: String,
    orderId: String,
    requestedAt: Date
  }
}, { timestamps: true });

// membershipHistory is the record of truth; plan/paymentStatus summarise its latest entry.
// Warn (never block) when a save leaves them disagreeing, so new drift shows up in the logs.
// Existing drift is listed and repaired by /api/migrate/data-health.
UserSchema.post('save', function (doc) {
  try {
    if (doc.isDeleted || !doc.membershipHistory || !doc.membershipHistory.length) return;
    const issues = checkMembership(doc, { includeEndDate: false }).filter(i => i.code !== 'no_history');
    if (issues.length) {
      console.warn(`⚠️ Membership drift for user ${doc._id}: ${issues.map(i => i.code).join(', ')}`);
    }
  } catch (_) { /* a warning must never break a save */ }
});

// Add Indexes for performance and scalability
UserSchema.index({ phone: 1 }, { unique: true, sparse: true });
UserSchema.index({ name: 1 });                    // For alphabetical sort in getAllUsers
UserSchema.index({ subscriptionStatus: 1 });
UserSchema.index({ endDate: 1 });
UserSchema.index({ createdAt: -1 });
UserSchema.index({ isDeleted: 1 });
// Compound index for dashboard summary queries (isDeleted + endDate together)
UserSchema.index({ isDeleted: 1, endDate: 1 });
UserSchema.index({ isDeleted: 1, paymentStatus: 1 });
// getAllUsers: non-deleted members sorted by name
UserSchema.index({ isDeleted: 1, name: 1 });
// Revenue reports (subscriptionService) match confirmed history entries in a date range
UserSchema.index({ 'membershipHistory.paymentStatus': 1, 'membershipHistory.date': 1 });

// Add a method to check if subscription is expired
UserSchema.methods.isExpired = function () {
  return new Date() > new Date(this.endDate);
};

module.exports = mongoose.model('User', UserSchema);