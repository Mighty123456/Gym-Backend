const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const validator = require('validator');
const Admin = require('../models/Admin');
const Settings = require('../models/Settings');
const { clearSettingsCache } = require('../utils/formatters');
const { invalidateAdminCache, invalidateAllAdminCache } = require('../middleware/auth');
const {
  DEFAULT_ROLE_PERMISSIONS, sanitizePermissions, getRolePermissionsFromSettings,
} = require('../utils/permissions');

const ROLES = ['owner', 'receptionist', 'trainer'];
const bad = (res, message, code = 400) => res.status(code).json({ status: 'error', message });
const clean = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const roleOf = (a) => (['receptionist', 'trainer'].includes(a.role) ? a.role : 'owner');

const toDto = (a) => ({
  id: a._id,
  name: a.name || '',
  email: a.email,
  role: roleOf(a),
  isActive: a.isActive !== false,
  lastLoginAt: a.lastLoginAt || null,
  createdAt: a.createdAt || null,
  permissions: a.permissions || { useCustom: false, sections: [], actions: {} }
});

const passwordError = (p) => {
  if (typeof p !== 'string' || p.length < 8) return 'Password must be at least 8 characters.';
  if (p.length > 128) return 'Password is too long.';
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return 'Password must contain letters and numbers.';
  return null;
};

// Owners whose accounts are active (legacy accounts with no role stored count as owner)
const activeOwnerCount = () =>
  Admin.countDocuments({ isActive: { $ne: false }, role: { $nin: ['receptionist', 'trainer'] } });

// GET /api/staff
exports.listStaff = async (req, res) => {
  try {
    const staff = await Admin.find().select('name email role isActive lastLoginAt createdAt permissions').sort({ createdAt: 1 }).lean();
    res.json({ status: 'success', data: staff.map(toDto), me: String(req.user.id) });
  } catch (e) {
    console.error('listStaff:', e);
    bad(res, 'Failed to load staff', 500);
  }
};

// POST /api/staff { name, email, password, role }
exports.createStaff = async (req, res) => {
  try {
    const name = clean(req.body.name, 80);
    const email = clean(req.body.email, 120).toLowerCase();
    const role = ROLES.includes(req.body.role) ? req.body.role : 'receptionist';
    if (!name) return bad(res, 'Name is required.');
    if (!validator.isEmail(email)) return bad(res, 'Please enter a valid email.');
    const pErr = passwordError(req.body.password);
    if (pErr) return bad(res, pErr);
    if (await Admin.exists({ email })) return bad(res, 'A staff account with this email already exists.', 409);

    const staff = await Admin.create({
      name,
      email,
      role,
      password: await bcrypt.hash(req.body.password, 12),
      isActive: true,
      createdBy: req.user.id
    });
    res.status(201).json({ status: 'success', data: toDto(staff) });
  } catch (e) {
    if (e.code === 11000) return bad(res, 'A staff account with this email already exists.', 409);
    console.error('createStaff:', e);
    bad(res, 'Failed to create staff account', 500);
  }
};

// PATCH /api/staff/:id { name?, role?, isActive?, password? }
exports.updateStaff = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return bad(res, 'Invalid staff id');
    const staff = await Admin.findById(id);
    if (!staff) return bad(res, 'Staff account not found', 404);
    const isSelf = String(staff._id) === String(req.user.id);
    let revokeSessions = false;

    if (req.body.name !== undefined) {
      const name = clean(req.body.name, 80);
      if (!name) return bad(res, 'Name cannot be empty.');
      staff.name = name;
    }

    const losingOwner =
      (req.body.role !== undefined && req.body.role !== 'owner' && roleOf(staff) === 'owner') ||
      (req.body.isActive === false && staff.isActive !== false && roleOf(staff) === 'owner');
    if (isSelf && ((req.body.role !== undefined && req.body.role !== 'owner') || req.body.isActive === false)) {
      return bad(res, 'You cannot demote or disable your own account. Ask another owner.');
    }
    if (losingOwner && (await activeOwnerCount()) <= 1) {
      return bad(res, 'There must always be at least one active owner.');
    }

    if (req.body.role !== undefined) {
      if (!ROLES.includes(req.body.role)) return bad(res, 'Invalid role');
      if (req.body.role !== roleOf(staff)) { staff.role = req.body.role; revokeSessions = true; }
    }
    if (req.body.isActive !== undefined) {
      const active = req.body.isActive !== false;
      if (active !== (staff.isActive !== false)) { staff.isActive = active; revokeSessions = !active || revokeSessions; }
    }
    if (req.body.password !== undefined && req.body.password !== '') {
      const pErr = passwordError(req.body.password);
      if (pErr) return bad(res, pErr);
      staff.password = await bcrypt.hash(req.body.password, 12);
      revokeSessions = true;
    }

    // Sign the person out everywhere when their access or password changes
    if (revokeSessions && !isSelf) staff.tokenVersion = (staff.tokenVersion || 0) + 1;
    await staff.save();
    invalidateAdminCache(staff._id);
    res.json({ status: 'success', data: toDto(staff) });
  } catch (e) {
    console.error('updateStaff:', e);
    bad(res, 'Failed to update staff account', 500);
  }
};

// DELETE /api/staff/:id
exports.deleteStaff = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return bad(res, 'Invalid staff id');
    if (String(id) === String(req.user.id)) return bad(res, 'You cannot delete your own account.');
    const staff = await Admin.findById(id).select('role isActive');
    if (!staff) return bad(res, 'Staff account not found', 404);
    if (roleOf(staff) === 'owner' && staff.isActive !== false && (await activeOwnerCount()) <= 1) {
      return bad(res, 'There must always be at least one active owner.');
    }
    await Admin.deleteOne({ _id: id });
    invalidateAdminCache(id);
    res.json({ status: 'success', message: 'Staff account deleted' });
  } catch (e) {
    console.error('deleteStaff:', e);
    bad(res, 'Failed to delete staff account', 500);
  }
};

// GET /api/staff/trainers — active trainers, for the "assign trainer" picker (owner + receptionist)
exports.listTrainers = async (req, res) => {
  try {
    const list = await Admin.find({ role: 'trainer', isActive: { $ne: false } }).select('name email').sort({ name: 1 }).lean();
    res.json({ status: 'success', data: list.map((a) => ({ id: a._id, name: a.name || a.email })) });
  } catch (e) {
    res.status(500).json({ status: 'error', message: 'Failed to load trainers' });
  }
};

// POST /api/staff/punch — staff member punches in for today (IST)
exports.punchStaffAttendance = async (req, res) => {
  try {
    const StaffAttendance = require('../models/StaffAttendance');
    const { istDateString } = require('../utils/formatters');
    const today = istDateString();
    try {
      const doc = await StaffAttendance.create({
        staff: req.user.id,
        date: today,
        note: clean(req.body?.note, 200),
      });
      return res.status(201).json({ status: 'success', alreadyPunched: false, data: doc });
    } catch (e) {
      if (e && e.code === 11000) {
        const existing = await StaffAttendance.findOne({ staff: req.user.id, date: today }).lean();
        return res.status(200).json({ status: 'success', alreadyPunched: true, data: existing });
      }
      throw e;
    }
  } catch (e) {
    console.error('punchStaffAttendance:', e);
    bad(res, 'Failed to punch attendance', 500);
  }
};

// GET /api/staff/attendance?month=&year= — monthly attendance summary
exports.getStaffAttendanceSummary = async (req, res) => {
  try {
    const StaffAttendance = require('../models/StaffAttendance');
    const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
    const month = req.query.month !== undefined ? Number(req.query.month) : nowIst.getUTCMonth();
    const year = req.query.year !== undefined ? Number(req.query.year) : nowIst.getUTCFullYear();
    const prefix = `${year}-${String(month + 1).padStart(2, '0')}-`;

    const match = { date: { $regex: `^${prefix}` } };
    if (req.user.staffRole !== 'owner') {
      match.staff = new mongoose.Types.ObjectId(req.user.id);
    }

    const counts = await StaffAttendance.aggregate([
      { $match: match },
      { $group: { _id: '$staff', daysWorked: { $sum: 1 }, lastDate: { $max: '$date' } } },
    ]);

    const staffList = await Admin.find(req.user.staffRole === 'owner' ? {} : { _id: req.user.id })
      .select('name email role isActive')
      .lean();
    const countMap = new Map(counts.map((c) => [String(c._id), c]));

    const data = staffList.map((s) => {
      const c = countMap.get(String(s._id));
      return {
        staffId: s._id,
        name: s.name || s.email,
        role: roleOf(s),
        daysWorked: c ? c.daysWorked : 0,
        lastDate: c ? c.lastDate : null,
      };
    });

    res.json({ status: 'success', month, year, data });
  } catch (e) {
    console.error('getStaffAttendanceSummary:', e);
    bad(res, 'Failed to load staff attendance', 500);
  }
};

// POST /api/staff/payroll-sync — record a salary expense into Expenses
exports.syncPayrollExpense = async (req, res) => {
  try {
    const Expense = require('../models/Expense');
    const { staffName, amount, daysWorked, month, year, paymentMethod } = req.body || {};
    const numAmount = Number(amount);
    if (!staffName || !Number.isFinite(numAmount) || numAmount <= 0) {
      return bad(res, 'Staff name and valid salary amount (> 0) are required.');
    }
    const monthLabel = new Date(Date.UTC(Number(year) || new Date().getUTCFullYear(), Number(month) ?? new Date().getUTCMonth(), 1))
      .toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });

    const expense = await Expense.create({
      title: `Salary: ${clean(staffName, 60)} (${monthLabel})`,
      amount: numAmount,
      category: 'Salaries',
      date: new Date(),
      paymentMethod: paymentMethod === 'Cash' ? 'Cash' : 'Online',
      description: `Synced from staff attendance (${Number(daysWorked) || 0} days worked)`,
    });

    res.status(201).json({ status: 'success', data: expense });
  } catch (e) {
    console.error('syncPayrollExpense:', e);
    bad(res, 'Failed to sync payroll expense', 500);
  }
};

// GET /api/staff/permissions — role defaults & per-staff overrides (owner only)
exports.getPermissions = async (req, res) => {
  try {
    const [settingsDoc, staff] = await Promise.all([
      Settings.getSettings(),
      Admin.find().select('name email role isActive permissions').sort({ createdAt: 1 }).lean(),
    ]);
    res.json({
      status: 'success',
      data: {
        defaults: DEFAULT_ROLE_PERMISSIONS,
        rolePermissions: getRolePermissionsFromSettings(settingsDoc),
        staff: staff.map(toDto),
      },
    });
  } catch (e) {
    console.error('getPermissions:', e);
    bad(res, 'Failed to load permissions', 500);
  }
};

// PUT /api/staff/permissions — save role defaults or per-staff override (owner only)
exports.updatePermissions = async (req, res) => {
  try {
    const { targetType, role, staffId, useCustom, sections, actions } = req.body || {};

    if (targetType === 'role') {
      if (!['receptionist', 'trainer'].includes(role)) {
        return bad(res, 'Only receptionist and trainer role permissions can be customized.');
      }
      const cleanPerms = sanitizePermissions({ sections, actions }, role);
      const settingsDoc = await Settings.getSettings();
      if (!settingsDoc.rolePermissions) settingsDoc.rolePermissions = {};
      settingsDoc.rolePermissions[role] = cleanPerms;
      settingsDoc.markModified('rolePermissions');
      await settingsDoc.save();
      clearSettingsCache();
      invalidateAllAdminCache();
      return res.json({ status: 'success', data: { role, permissions: cleanPerms } });
    }

    if (targetType === 'staff') {
      if (!mongoose.Types.ObjectId.isValid(staffId)) return bad(res, 'Invalid staff ID');
      const staff = await Admin.findById(staffId);
      if (!staff) return bad(res, 'Staff account not found', 404);
      const staffRole = roleOf(staff);
      if (staffRole === 'owner') return bad(res, 'Owner accounts always have full access.');

      const custom = Boolean(useCustom);
      const cleanPerms = custom ? sanitizePermissions({ sections, actions }, staffRole) : { sections: [], actions: {} };
      staff.permissions = { useCustom: custom, sections: cleanPerms.sections, actions: cleanPerms.actions };
      staff.markModified('permissions');
      await staff.save();
      invalidateAdminCache(staff._id);
      return res.json({ status: 'success', data: toDto(staff) });
    }

    return bad(res, 'targetType must be "role" or "staff"');
  } catch (e) {
    console.error('updatePermissions:', e);
    bad(res, 'Failed to save permissions', 500);
  }
};
