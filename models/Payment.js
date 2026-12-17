const mongoose = require('mongoose');

const PaymentSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false
    },
    sale: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StoreSale',
      required: false
    },
    orderId: {
      type: String,
      required: true,
      unique: true
    },
    amount: {
      type: Number,
      required: true
    },
    currency: {
      type: String,
      default: 'INR'
    },
    status: {
      type: String,
      enum: ['created', 'paid', 'failed', 'expired', 'cancelled'], // cancelled = renewal rejected/superseded; never applied
      default: 'created'
    },
    expiresAt: Date,
    upiIntent: String,
    qrImage: String,
    transactionRef: String,
    razorpayPaymentId: String,
    razorpaySignature: String,
    paidAt: Date,
    // What this order pays for. Older orders don't have these; code falls back to meta.
    kind: {
      type: String,
      enum: ['join', 'renewal', 'store']
    },
    plan: String,
    // The membershipHistory entry (subdocument _id) this order pays for
    historyEntryId: mongoose.Schema.Types.ObjectId,
    // Money arrived but could not be applied automatically (entry rejected / already paid / missing).
    // Listed for the admin until they resolve it with a note.
    needsReview: { type: Boolean, default: false },
    reviewReason: String,
    reviewedAt: Date,
    reviewNote: String,
    meta: {
      type: Object,
      default: {}
    }
  },
  { timestamps: true }
);

// An order pays for exactly one thing: a membership (user) or a store sale (sale)
PaymentSchema.pre('validate', function (next) {
  if (Boolean(this.user) === Boolean(this.sale)) {
    return next(new Error('A payment must belong to exactly one of: a member or a store sale'));
  }
  next();
});

// Performance & Scalability Indexes
PaymentSchema.index({ sale: 1 });
PaymentSchema.index({ needsReview: 1, createdAt: -1 });
PaymentSchema.index({ user: 1, createdAt: -1 });
PaymentSchema.index({ status: 1 });
PaymentSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Payment', PaymentSchema);

