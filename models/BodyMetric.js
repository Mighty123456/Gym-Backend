const mongoose = require('mongoose');

/**
 * Monthly / periodic body measurements & fitness progress logged by a member in /member PWA.
 * Stored in its own collection so GET /api/users stays lightweight.
 */
const BodyMetricSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  recordedAt: { type: Date, default: Date.now },
  weightKg: { type: Number, min: 20, max: 350, default: null },
  bodyFatPct: { type: Number, min: 2, max: 75, default: null },
  waistCm: { type: Number, min: 30, max: 250, default: null },
  neckCm: { type: Number, min: 18, max: 75, default: null },
  hipCm: { type: Number, min: 45, max: 250, default: null },
  chestCm: { type: Number, min: 40, max: 250, default: null },
  armsCm: { type: Number, min: 15, max: 100, default: null },
  photoUrl: { type: String, trim: true, default: '' },
  photoPublicId: { type: String, trim: true, default: '' },
  notes: { type: String, trim: true, maxlength: 300, default: '' },
}, { timestamps: true });

BodyMetricSchema.index({ user: 1, recordedAt: -1 });

module.exports = mongoose.model('BodyMetric', BodyMetricSchema);
