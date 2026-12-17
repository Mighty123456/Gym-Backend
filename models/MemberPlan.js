const mongoose = require('mongoose');
const { PlanSectionSchema, PlanAttachmentSchema } = require('./PlanTemplate');

/**
 * A plan assigned to one member: a customised copy of a template (or written from scratch).
 * Kept out of the User document so GET /api/users stays light.
 * Only one active plan per member per type; assigning a new one archives the old one.
 */
const MemberPlanSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: { type: String, enum: ['diet', 'workout'], default: 'diet' },
  template: { type: mongoose.Schema.Types.ObjectId, ref: 'PlanTemplate', default: null },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  goal: { type: String, trim: true, maxlength: 100, default: '' },
  summary: { type: String, trim: true, maxlength: 200, default: '' },
  sections: { type: [PlanSectionSchema], default: [] },
  notes: { type: String, trim: true, maxlength: 1500, default: '' },
  attachment: { type: PlanAttachmentSchema, default: null },
  assignedAt: { type: Date, default: Date.now },
  validTill: { type: Date, default: null },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });

// At most one active plan of each type per member
MemberPlanSchema.index(
  { user: 1, type: 1 },
  { unique: true, partialFilterExpression: { isActive: true } }
);

module.exports = mongoose.model('MemberPlan', MemberPlanSchema);
