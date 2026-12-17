const mongoose = require('mongoose');
const PlanTemplate = require('../models/PlanTemplate');
const MemberPlan = require('../models/MemberPlan');
const User = require('../models/User');
const { runInBackground } = require('../utils/background');
// pdfkit is slow to load: only on PDF requests
const generatePlanPDF = (...a) => require('../services/planPdfService').generatePlanPDF(...a);

const TYPES = ['diet', 'workout'];
const LIMITS = { sections: 15, items: 30 };

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const bad = (res, message, code = 400) => res.status(code).json({ status: 'error', message });
const isId = (id) => mongoose.Types.ObjectId.isValid(id);

/**
 * Attachments must be files this gym uploaded through /api/plans/upload (our Cloudinary
 * account), never arbitrary links someone pasted in.
 */
const cleanAttachment = (a) => {
  if (!a) return { attachment: null };
  const url = str(a.url, 500);
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  let okHost = false;
  try {
    const u = new URL(url);
    okHost = u.protocol === 'https:' && u.hostname === 'res.cloudinary.com' && (!cloud || u.pathname.startsWith(`/${cloud}/`));
  } catch { okHost = false; }
  if (!okHost) return { error: 'Invalid attachment. Please upload the file again.' };
  return {
    attachment: {
      url,
      publicId: str(a.publicId, 300),
      resourceType: a.resourceType === 'image' ? 'image' : 'raw',
      name: str(a.name, 150) || 'file',
      mimeType: str(a.mimeType, 120),
      size: Math.max(0, Number(a.size) || 0)
    }
  };
};

/** Validate + normalise plan content coming from the admin UI. Returns { value } or { error }. */
const cleanPlanBody = (body = {}) => {
  const type = TYPES.includes(body.type) ? body.type : 'diet';
  const name = str(body.name, 100);
  if (!name) return { error: 'Plan name is required.' };
  const { attachment, error: attErr } = cleanAttachment(body.attachment);
  if (attErr) return { error: attErr };
  const rawSections = Array.isArray(body.sections) ? body.sections : [];
  // A plan is either typed in (sections), an uploaded file, or both
  if (rawSections.length === 0 && !attachment) {
    return { error: type === 'diet' ? 'Add at least one meal or upload a diet file.' : 'Add at least one workout day or upload a file.' };
  }
  if (rawSections.length > LIMITS.sections) return { error: `At most ${LIMITS.sections} sections allowed.` };

  const sections = [];
  for (const s of rawSections) {
    const title = str(s?.title, 80);
    if (!title) return { error: 'Every section needs a title (e.g. Breakfast or Day 1).' };
    const items = (Array.isArray(s.items) ? s.items : [])
      .map((i) => str(i, 300))
      .filter(Boolean);
    if (items.length > LIMITS.items) return { error: `"${title}" has more than ${LIMITS.items} items.` };
    sections.push({ title, time: str(s.time, 40), items, notes: str(s.notes, 500) });
  }

  return {
    value: {
      type,
      name,
      goal: str(body.goal, 100),
      summary: str(body.summary, 200),
      sections,
      notes: str(body.notes, 1500),
      attachment
    }
  };
};

const pdfResponse = (res, buffer, filename) => {
  const safe = filename.replace(/[^a-z0-9._-]+/gi, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safe}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(buffer);
};

// =============================== ADMIN: file upload ===============================

// POST /api/plans/upload (multipart "file") → attachment object to save with a template / plan
exports.uploadAttachment = async (req, res) => {
  try {
    const { looksValid } = require('../middleware/docUpload');
    const { uploadDocumentToCloudinary } = require('../services/cloudinaryService');
    const file = req.file;
    if (!file) return bad(res, 'Please choose a file to upload.');
    const ext = require('path').extname(file.originalname || '').toLowerCase();
    if (!looksValid(file.buffer, ext)) return bad(res, 'This file looks damaged or is not really a ' + ext.slice(1).toUpperCase() + ' file.');

    const isImage = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
    const up = await uploadDocumentToCloudinary(file.buffer, { folder: 'gym-plans', originalName: file.originalname, isImage });
    res.status(201).json({
      status: 'success',
      data: {
        url: up.url,
        publicId: up.publicId,
        resourceType: up.resourceType === 'image' ? 'image' : 'raw',
        name: String(file.originalname || 'file').slice(0, 150),
        mimeType: file.mimetype === 'application/octet-stream' ? '' : file.mimetype,
        size: file.size
      }
    });
  } catch (e) {
    console.error('uploadAttachment:', e);
    bad(res, 'Upload failed. Please try again.', 500);
  }
};

// =============================== ADMIN: templates ===============================

exports.listTemplates = async (req, res) => {
  try {
    const filter = { isActive: true };
    if (TYPES.includes(req.query.type)) filter.type = req.query.type;
    const templates = await PlanTemplate.find(filter).sort({ updatedAt: -1 }).lean();
    res.json({ status: 'success', data: templates });
  } catch (e) {
    console.error('listTemplates:', e);
    bad(res, 'Failed to load templates', 500);
  }
};

exports.createTemplate = async (req, res) => {
  try {
    const { value, error } = cleanPlanBody(req.body);
    if (error) return bad(res, error);
    const tpl = await PlanTemplate.create(value);
    res.status(201).json({ status: 'success', data: tpl });
  } catch (e) {
    console.error('createTemplate:', e);
    bad(res, 'Failed to create template', 500);
  }
};

exports.updateTemplate = async (req, res) => {
  try {
    if (!isId(req.params.id)) return bad(res, 'Invalid template id');
    const { value, error } = cleanPlanBody(req.body);
    if (error) return bad(res, error);
    const tpl = await PlanTemplate.findOneAndUpdate({ _id: req.params.id, isActive: true }, value, { new: true, runValidators: true });
    if (!tpl) return bad(res, 'Template not found', 404);
    res.json({ status: 'success', data: tpl });
  } catch (e) {
    console.error('updateTemplate:', e);
    bad(res, 'Failed to update template', 500);
  }
};

// Soft delete: members keep their copies; the template just disappears from the list
exports.deleteTemplate = async (req, res) => {
  try {
    if (!isId(req.params.id)) return bad(res, 'Invalid template id');
    const tpl = await PlanTemplate.findByIdAndUpdate(req.params.id, { isActive: false });
    if (!tpl) return bad(res, 'Template not found', 404);
    res.json({ status: 'success', message: 'Template deleted' });
  } catch (e) {
    console.error('deleteTemplate:', e);
    bad(res, 'Failed to delete template', 500);
  }
};

// =============================== ADMIN: member plans ===============================

// Active plans of one member (+ last few archived for history)
exports.getMemberPlans = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isId(userId)) return bad(res, 'Invalid member id');
    const plans = await MemberPlan.find({ user: userId }).sort({ isActive: -1, assignedAt: -1 }).limit(20).lean();
    res.json({
      status: 'success',
      data: {
        active: plans.filter((p) => p.isActive),
        history: plans.filter((p) => !p.isActive).slice(0, 10)
      }
    });
  } catch (e) {
    console.error('getMemberPlans:', e);
    bad(res, 'Failed to load member plans', 500);
  }
};

/**
 * Assign (or replace) a member's plan of a given type.
 * Body: plan content (usually a template copy the admin tweaked) + optional templateId, validTill, notify.
 */
exports.assignPlan = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { userId } = req.params;
    if (!isId(userId)) return bad(res, 'Invalid member id');
    const { value, error } = cleanPlanBody(req.body);
    if (error) return bad(res, error);

    const user = await User.findOne({ _id: userId, isDeleted: { $ne: true } }).select('name email').lean();
    if (!user) return bad(res, 'Member not found', 404);

    let validTill = null;
    if (req.body.validTill) {
      validTill = new Date(req.body.validTill);
      if (isNaN(validTill.getTime())) return bad(res, 'Invalid "valid till" date');
    }
    const template = isId(req.body.templateId) ? req.body.templateId : null;

    let plan;
    await session.withTransaction(async () => {
      await MemberPlan.updateMany({ user: userId, type: value.type, isActive: true }, { $set: { isActive: false } }, { session });
      [plan] = await MemberPlan.create([{ ...value, user: userId, template, validTill, assignedAt: new Date(), isActive: true }], { session });
    });

    if (req.body.notify && user.email) {
      runInBackground('plan assigned email', async () => {
        const { sendEmail } = require('../services/emailService');
        const { getFrontendUrl } = require('../config/urls');
        const label = value.type === 'diet' ? 'diet plan' : 'workout plan';
        const esc = (s) => String(s).replace(/[<>&"']/g, '');
        const appUrl = `${String(getFrontendUrl() || '').replace(/\/+$/, '')}/member`;
        await sendEmail({
          email: user.email,
          subject: `Your new ${label} is ready - {{GYM_NAME}}`,
          html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px">
            <h2 style="color:#0f172a">Hi ${esc(user.name)}, your ${label} is ready 💪</h2>
            <p style="color:#334155">Your trainer at {{GYM_NAME}} has assigned you <strong>${esc(value.name)}</strong>.</p>
            <p style="color:#334155">Open the member app to view it anytime and download it as a PDF.</p>
            <p><a href="${appUrl}" style="display:inline-block;background:#f59e0b;color:#000;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Open Member App</a></p>
          </div>`
        });
      });
    }

    res.status(201).json({ status: 'success', data: plan });
  } catch (e) {
    console.error('assignPlan:', e);
    bad(res, 'Failed to assign plan', 500);
  } finally {
    await session.endSession();
  }
};

// Remove (archive) a member's active plan
exports.removePlan = async (req, res) => {
  try {
    if (!isId(req.params.planId)) return bad(res, 'Invalid plan id');
    const plan = await MemberPlan.findByIdAndUpdate(req.params.planId, { isActive: false }, { new: true });
    if (!plan) return bad(res, 'Plan not found', 404);
    res.json({ status: 'success', message: 'Plan removed' });
  } catch (e) {
    console.error('removePlan:', e);
    bad(res, 'Failed to remove plan', 500);
  }
};

exports.adminPlanPdf = async (req, res) => {
  try {
    if (!isId(req.params.planId)) return bad(res, 'Invalid plan id');
    const plan = await MemberPlan.findById(req.params.planId).lean();
    if (!plan) return bad(res, 'Plan not found', 404);
    if (!plan.sections?.length) return bad(res, 'This plan is an uploaded file. Open the attached file instead.', 409);
    const user = await User.findById(plan.user).select('name').lean();
    const buf = await generatePlanPDF(plan, user);
    pdfResponse(res, buf, `${plan.type}-plan-${user?.name || 'member'}.pdf`);
  } catch (e) {
    console.error('adminPlanPdf:', e);
    bad(res, 'Failed to generate PDF', 500);
  }
};

// =============================== MEMBER APP ===============================

// Member's own active plans. Expired/frozen members can still read their last plan.
exports.getMyPlans = async (req, res) => {
  try {
    const plans = await MemberPlan.find({ user: req.member._id, isActive: true })
      .select('type name goal summary sections notes attachment assignedAt validTill updatedAt')
      .lean();
    res.set('Cache-Control', 'private, no-cache');
    res.json({ status: 'success', data: plans });
  } catch (e) {
    console.error('getMyPlans:', e);
    bad(res, 'Failed to load your plans', 500);
  }
};

exports.myPlanPdf = async (req, res) => {
  try {
    const type = req.params.type;
    if (!TYPES.includes(type)) return bad(res, 'Invalid plan type');
    const plan = await MemberPlan.findOne({ user: req.member._id, type, isActive: true }).lean();
    if (!plan) return bad(res, 'No plan assigned yet', 404);
    if (!plan.sections?.length) return bad(res, 'Your plan is an attached file. Open it from the app.', 409);
    const buf = await generatePlanPDF(plan, req.member);
    pdfResponse(res, buf, `my-${type}-plan.pdf`);
  } catch (e) {
    console.error('myPlanPdf:', e);
    bad(res, 'Failed to generate PDF', 500);
  }
};
