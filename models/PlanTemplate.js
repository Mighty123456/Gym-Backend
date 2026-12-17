const mongoose = require('mongoose');

// One block of a plan: a meal slot ("Breakfast · 8:00 AM") or a workout day ("Day 1 · Chest")
const PlanSectionSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 80 },
  time: { type: String, trim: true, maxlength: 40, default: '' },
  items: [{ type: String, trim: true, maxlength: 300 }],
  notes: { type: String, trim: true, maxlength: 500, default: '' }
}, { _id: false });

// Uploaded file (PDF / TXT / Word / image) that goes with a plan
const PlanAttachmentSchema = new mongoose.Schema({
  url: { type: String, required: true, trim: true, maxlength: 500 },
  publicId: { type: String, trim: true, maxlength: 300, default: '' },
  resourceType: { type: String, enum: ['image', 'raw'], default: 'raw' },
  name: { type: String, trim: true, maxlength: 150, default: 'file' },
  mimeType: { type: String, trim: true, maxlength: 120, default: '' },
  size: { type: Number, min: 0, default: 0 }
}, { _id: false });

/**
 * Reusable diet / workout template the gym creates once (e.g. "Fat Loss · Veg")
 * and assigns to members in one click. Assigning copies it into MemberPlan, so
 * editing or deleting a template never changes plans already given to members.
 */
const PlanTemplateSchema = new mongoose.Schema({
  type: { type: String, enum: ['diet', 'workout'], default: 'diet', index: true },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  goal: { type: String, trim: true, maxlength: 100, default: '' },        // "Fat loss", "Muscle gain"
  summary: { type: String, trim: true, maxlength: 200, default: '' },     // "1800 kcal · 120 g protein"
  sections: { type: [PlanSectionSchema], default: [] },
  notes: { type: String, trim: true, maxlength: 1500, default: '' },
  attachment: { type: PlanAttachmentSchema, default: null },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });

module.exports = mongoose.model('PlanTemplate', PlanTemplateSchema);
module.exports.PlanSectionSchema = PlanSectionSchema;
module.exports.PlanAttachmentSchema = PlanAttachmentSchema;
