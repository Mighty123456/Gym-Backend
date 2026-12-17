const mongoose = require('mongoose');

const PTPackageSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  trainer: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  packageName: { type: String, required: true, trim: true, maxlength: 100 },
  totalSessions: { type: Number, required: true, min: 1, max: 500 },
  usedSessions: { type: Number, default: 0, min: 0 },
  price: { type: Number, required: true, min: 0 },
  commissionPct: { type: Number, default: 40, min: 0, max: 100 },
  paymentMode: { type: String, enum: ['cash', 'online'], default: 'cash' },
  status: { type: String, enum: ['active', 'completed', 'cancelled'], default: 'active', index: true },
  startedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, default: null },
  sessionsLog: [{
    punchedAt: { type: Date, default: Date.now },
    punchedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    note: { type: String, trim: true, maxlength: 200, default: '' },
  }],
}, { timestamps: true });

PTPackageSchema.index({ trainer: 1, startedAt: -1 });

module.exports = mongoose.model('PTPackage', PTPackageSchema);
