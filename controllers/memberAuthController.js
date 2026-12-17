const { istDaysLeft, istDateString, istTimeString } = require('../utils/formatters');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const { normalizeEmail, normalizePhone, findContactConflict, conflictMessage } = require('../utils/contact');
const { uploadToCloudinary, deleteFromCloudinary, extractCloudinaryPublicId } = require('../services/cloudinaryService');
const { runInBackground } = require('../utils/background');

// Visit counts + today's punch, queried in parallel. Shared by login and profile.
const getMemberStats = async (userId) => {
  const today = istDateString(); // IST — toISOString() is UTC and shifts 00:00–05:30 IST
  const currentMonth = today.slice(0, 7);
  const [totalDays, monthDays, todayPunch] = await Promise.all([
    Attendance.countDocuments({ userId }),
    Attendance.countDocuments({ userId, date: { $gte: `${currentMonth}-01`, $lte: `${currentMonth}-31` } }),
    Attendance.findOne({ userId, date: today }).select('checkInTime').lean()
  ]);
  return {
    totalDays,
    monthDays,
    checkedInToday: Boolean(todayPunch),
    todayCheckInTime: todayPunch ? todayPunch.checkInTime : null
  };
};

const PROFILE_FIELDS = 'name phone email gender address photo plan originalJoinDate startDate endDate ' +
  'paymentMethod paymentStatus subscriptionStatus isFrozen frozenAt freezeReason hasCustomPin pin ' +
  'heightCm age fitnessGoal renewals membershipHistory isDeleted';

const VALID_GENDERS = ['Male', 'Female', 'Other'];


const formatMemberPayload = (user, stats) => {
  const daysLeft = istDaysLeft(new Date(user.endDate));
  const subscriptionState = daysLeft < 0 ? 'expired' : daysLeft <= 7 ? 'expiring' : 'active';

  return {
    id: user._id,
    name: user.name,
    phone: user.phone,
    email: user.email,
    gender: user.gender,
    address: user.address,
    photo: user.photo,
    plan: user.plan,
    originalJoinDate: user.originalJoinDate || user.startDate,
    startDate: user.startDate,
    endDate: user.endDate,
    paymentMethod: user.paymentMethod,
    paymentStatus: user.paymentStatus,
    subscriptionStatus: user.subscriptionStatus,
    subscriptionState,
    daysLeft,
    isFrozen: Boolean(user.isFrozen),
    frozenAt: user.frozenAt,
    freezeReason: user.freezeReason,
    hasCustomPin: Boolean(user.hasCustomPin),
    pinLength: user.pin ? user.pin.length : 4,
    heightCm: user.heightCm ?? null,
    age: user.age ?? null,
    fitnessGoal: user.fitnessGoal || 'maintain',
    renewals: user.renewals || [],
    membershipHistory: user.membershipHistory || [],
    stats
  };
};

/**
 * Member login using Mobile Number + 4-digit PIN
 */
exports.memberLogin = async (req, res) => {
  try {
    const { phone, pin } = req.body;

    if (!phone || !pin) {
      return res.status(400).json({
        status: 'error',
        message: 'Mobile number and PIN are required.'
      });
    }

    // Normalize before lookup: "+91 98765 43210", "098765 43210" and "9876543210" are the
    // same member (stored phones are plain 10 digits). The PIN rule itself is unchanged.
    const cleanPhone = normalizePhone(phone);
    const cleanPin = String(pin).trim();
    if (!cleanPhone) {
      return res.status(400).json({
        status: 'error',
        message: 'Please enter a valid 10-digit mobile number.'
      });
    }

    // Find member by phone
    const user = await User.findOne({
      phone: cleanPhone,
      isDeleted: false
    }).select(PROFILE_FIELDS).lean();

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'No registered member found with this mobile number.'
      });
    }

    // Determine correct PIN:
    // Last 4 digits of their phone number (custom PINs were retired; kiosk uses the same rule)
    const defaultPin = cleanPhone.slice(-4);
    const isValid = cleanPin === defaultPin;

    if (!isValid) {
      return res.status(401).json({
        status: 'error',
        message: 'Incorrect PIN. Enter the last 4 digits of your mobile number.'
      });
    }

    const stats = await getMemberStats(user._id);

    // Generate persistent 1-year member JWT token
    const token = jwt.sign(
      {
        id: user._id,
        role: 'member',
        phone: user.phone
      },
      process.env.JWT_SECRET,
      { expiresIn: '365d' }
    );

    res.status(200).json({
      status: 'success',
      token,
      member: formatMemberPayload(user, stats)
    });
  } catch (error) {
    console.error('Member login error:', error);
    res.status(500).json({ status: 'error', message: 'Internal server error during login' });
  }
};

/**
 * Get logged-in member profile, streak, and recent attendance
 */
exports.getMemberProfile = async (req, res) => {
  try {
    // protectMember loads a slim record; the profile needs history arrays too
    const [user, stats] = await Promise.all([
      User.findById(req.member._id).select(PROFILE_FIELDS).lean(),
      getMemberStats(req.member._id)
    ]);
    if (!user || user.isDeleted) {
      return res.status(401).json({ status: 'error', message: 'Member profile no longer exists.' });
    }

    res.status(200).json({
      status: 'success',
      member: formatMemberPayload(user, stats)
    });
  } catch (error) {
    console.error('Error fetching member profile:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

/**
 * Update logged-in member personal details (name, email, gender, address, photo).
 * Phone number, plan, dates, payment status, freeze status, and PIN are strictly admin-only.
 */
exports.updateMemberProfile = async (req, res) => {
  let uploadedPhotoUrl = null;
  try {
    const body = req.body || {};
    const updates = {};

    if (body.name !== undefined) {
      const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
      if (!cleanName) {
        return res.status(400).json({ status: 'error', field: 'name', message: 'Name is required.' });
      }
      updates.name = cleanName;
    }

    if (body.email !== undefined) {
      const cleanEmail = normalizeEmail(body.email);
      if (!cleanEmail) {
        return res.status(400).json({ status: 'error', field: 'email', message: 'Please enter a valid email address.' });
      }
      updates.email = cleanEmail;
    }

    if (body.gender !== undefined) {
      const cleanGender = typeof body.gender === 'string' ? body.gender.trim() : '';
      if (!VALID_GENDERS.includes(cleanGender)) {
        return res.status(400).json({ status: 'error', field: 'gender', message: 'Gender must be Male, Female, or Other.' });
      }
      updates.gender = cleanGender;
    }

    if (body.address !== undefined) {
      const cleanAddress = typeof body.address === 'string' ? body.address.trim() : '';
      if (!cleanAddress) {
        return res.status(400).json({ status: 'error', field: 'address', message: 'Address is required.' });
      }
      updates.address = cleanAddress;
    }

    if (body.heightCm !== undefined) {
      const h = body.heightCm === '' || body.heightCm === null ? null : Number(body.heightCm);
      if (h !== null && (!Number.isFinite(h) || h < 80 || h > 260)) {
        return res.status(400).json({ status: 'error', field: 'heightCm', message: 'Height must be between 80 and 260 cm.' });
      }
      updates.heightCm = h;
    }

    if (body.age !== undefined) {
      const a = body.age === '' || body.age === null ? null : Number(body.age);
      if (a !== null && (!Number.isFinite(a) || a < 10 || a > 110)) {
        return res.status(400).json({ status: 'error', field: 'age', message: 'Age must be between 10 and 110.' });
      }
      updates.age = a;
    }

    if (body.fitnessGoal !== undefined) {
      const g = String(body.fitnessGoal || '').trim();
      if (!['fat_loss', 'muscle_gain', 'maintain'].includes(g)) {
        return res.status(400).json({ status: 'error', field: 'fitnessGoal', message: 'Invalid fitness goal.' });
      }
      updates.fitnessGoal = g;
    }

    if (Object.keys(updates).length === 0 && !req.file) {
      return res.status(400).json({ status: 'error', message: 'No profile details provided to update.' });
    }

    const currentUser = await User.findOne({ _id: req.member._id, isDeleted: false })
      .select('name email photo')
      .lean();
    if (!currentUser) {
      return res.status(401).json({ status: 'error', message: 'Member profile no longer exists.' });
    }

    if (updates.email && updates.email !== currentUser.email) {
      const conflict = await findContactConflict(User, {
        email: updates.email,
        excludeId: req.member._id
      });
      if (conflict) {
        return res.status(400).json({ status: 'error', field: conflict.field, message: conflictMessage(conflict) });
      }
    }

    if (req.file) {
      uploadedPhotoUrl = await uploadToCloudinary(req.file.buffer, req.file.mimetype, 'gym-users');
      updates.photo = uploadedPhotoUrl;
    }

    const updatedUser = await User.findOneAndUpdate(
      { _id: req.member._id, isDeleted: false },
      { $set: updates },
      { new: true, runValidators: true }
    ).select(PROFILE_FIELDS).lean();

    if (!updatedUser) {
      if (uploadedPhotoUrl) {
        const orphanId = extractCloudinaryPublicId(uploadedPhotoUrl);
        if (orphanId) runInBackground('cleanup orphaned member photo', () => deleteFromCloudinary(orphanId));
      }
      return res.status(401).json({ status: 'error', message: 'Member profile no longer exists.' });
    }

    // Delete replaced Cloudinary photo after DB update succeeds
    if (uploadedPhotoUrl) {
      const oldPublicId = extractCloudinaryPublicId(currentUser.photo);
      const newPublicId = extractCloudinaryPublicId(uploadedPhotoUrl);
      if (oldPublicId && oldPublicId !== newPublicId) {
        runInBackground('delete replaced member photo', () => deleteFromCloudinary(oldPublicId));
      }
    }

    if (updates.name && updates.name !== currentUser.name) {
      await Attendance.updateOne(
        { userId: updatedUser._id, date: istDateString() },
        { $set: { userName: updates.name } }
      ).catch((err) => console.warn('Could not sync today attendance name:', err.message));
    }

    try {
      require('./userController').invalidateUserCaches();
    } catch (err) {
      console.warn('Could not clear user caches after member profile update:', err.message);
    }

    const stats = await getMemberStats(updatedUser._id);
    res.status(200).json({
      status: 'success',
      message: 'Profile updated successfully.',
      member: formatMemberPayload(updatedUser, stats)
    });
  } catch (error) {
    if (uploadedPhotoUrl) {
      const orphanId = extractCloudinaryPublicId(uploadedPhotoUrl);
      if (orphanId) runInBackground('cleanup failed member photo upload', () => deleteFromCloudinary(orphanId));
    }
    if (error.code === 11000) {
      return res.status(400).json({
        status: 'error',
        field: 'email',
        message: conflictMessage({ field: 'email', isDeleted: false })
      });
    }
    console.error('Error updating member profile:', error);
    res.status(500).json({ status: 'error', message: error.message || 'Failed to update profile.' });
  }
};

/**
 * Member scan gym wall QR to punch attendance
 */
exports.memberScanCheckIn = async (req, res) => {
  try {
    const user = req.member;
    const { qrSecret } = req.body;

    // Verify QR secret to prevent remote punch from outside gym
    const EXPECTED_GYM_SECRET = process.env.GYM_ATTENDANCE_SECRET || 'STARGYM_PETLAD_ENTRANCE_VERIFIED';
    // The entrance QR may encode the kiosk link (https://<site>/check-in) instead of the raw secret.
    // Only OUR site counts — previously any https://anything.com/check-in was accepted.
    const trustedOrigins = new Set([...(req.app.locals.allowedOrigins || []), req.get('origin')].filter(Boolean));
    const isCheckInUrl = (() => {
      try {
        const u = new URL(String(qrSecret || '').trim());
        return /^https?:$/.test(u.protocol) &&
          trustedOrigins.has(u.origin) &&
          u.pathname.replace(/\/+$/, '') === '/check-in';
      } catch { return false; }
    })();
    if (qrSecret !== EXPECTED_GYM_SECRET && qrSecret !== 'STARGYM_ENTRANCE_PETLAD' && !isCheckInUrl) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid Gym QR code. Please scan the official QR code at the gym entrance.'
      });
    }

    if (user.isFrozen) {
      return res.status(403).json({
        status: 'error',
        message: 'Your membership is currently frozen. Please contact reception.'
      });
    }

    const istDate = istDateString();
    const attendanceController = require('./attendanceController');
    const daysLeft = istDaysLeft(user.endDate);
    const status = attendanceController.membershipStatus(daysLeft);

    const alreadyCheckedInResponse = (existing) => res.status(200).json({
      status: 'success',
      alreadyCheckedIn: true,
      message: `You are already checked in for today at ${istTimeString(existing.checkInTime)}!`,
      checkInTime: existing.checkInTime
    });

    // Check if already checked in today
    const existingPunch = await Attendance.findOne({ userId: user._id, date: istDate });
    if (existingPunch) return alreadyCheckedInResponse(existingPunch);

    const { punch, alreadyCheckedIn } = await attendanceController.savePunchOnce({
      userId: user._id,
      userName: user.name,
      userPhone: user.phone,
      plan: user.plan,
      date: istDate,
      checkInTime: new Date(),
      status,
      paymentStatus: user.paymentStatus || 'confirmed',
      method: 'qr_scan'
    });
    if (alreadyCheckedIn) return alreadyCheckedInResponse(punch);

    const userPayload = attendanceController.buildUserPayload(user, daysLeft, status);

    // Push live pop-up + tone to the admin attendance screen
    attendanceController.broadcastToReception({
      type: 'CHECK_IN',
      user: { ...userPayload, phone: user.phone }, // staff-only stream: full number
      checkInTime: punch.checkInTime,
      status
    });

    res.status(201).json({
      status: 'success',
      alreadyCheckedIn: false,
      message: `Welcome, ${user.name}! Check-in recorded.`,
      checkInTime: punch.checkInTime
    });
  } catch (error) {
    console.error('Error in member scan check-in:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

/**
 * Get member monthly attendance history for calendar view
 * Query param: ?month=YYYY-MM (defaults to current month)
 */
exports.getMemberMonthlyAttendance = async (req, res) => {
  try {
    const user = req.member;
    const requestedMonth = req.query.month || istDateString().slice(0, 7);

    // Validate format YYYY-MM
    if (typeof requestedMonth !== 'string' || !/^\d{4}-\d{2}$/.test(requestedMonth)) {
      return res.status(400).json({ status: 'error', message: 'Invalid month format. Expected YYYY-MM' });
    }

    const attendanceRecords = await Attendance.find({
      userId: user._id,
      date: { $gte: `${requestedMonth}-01`, $lte: `${requestedMonth}-31` }
    })
      .select('date checkInTime status method')
      .sort({ date: 1 })
      .lean();

    res.status(200).json({
      status: 'success',
      month: requestedMonth,
      totalAttendance: attendanceRecords.length,
      attendance: attendanceRecords
    });
  } catch (error) {
    console.error('Error fetching member monthly attendance:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

/**
 * Generate personal attendance QR code data URL for the logged-in member
 */
exports.getMemberPersonalQR = async (req, res) => {
  try {
    const user = req.member;
    const memberId = String(user._id);

    // Generate high contrast DataURL QR code encoding the member's MongoDB ID
    const qrDataUrl = await QRCode.toDataURL(memberId, {
      margin: 2,
      scale: 8,
      color: {
        dark: '#000000',
        light: '#ffffff'
      }
    });

    res.status(200).json({
      status: 'success',
      data: {
        memberId,
        memberName: user.name,
        phone: user.phone,
        qrDataUrl
      }
    });
  } catch (error) {
    console.error('Error generating personal member QR:', error);
    res.status(500).json({ status: 'error', message: 'Failed to generate member QR code' });
  }
};

exports.getMeasurements = async (req, res) => {
  try {
    const BodyMetric = require('../models/BodyMetric');
    const items = await BodyMetric.find({ user: req.member._id })
      .sort({ recordedAt: -1 })
      .limit(60)
      .lean();
    res.status(200).json({ status: 'success', data: items });
  } catch (error) {
    console.error('getMeasurements error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to load measurements' });
  }
};

exports.addMeasurement = async (req, res) => {
  try {
    const BodyMetric = require('../models/BodyMetric');
    const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
    const weightKg = num(req.body.weightKg);
    const bodyFatPct = num(req.body.bodyFatPct);
    const waistCm = num(req.body.waistCm);
    const neckCm = num(req.body.neckCm);
    const hipCm = num(req.body.hipCm);
    const chestCm = num(req.body.chestCm);
    const armsCm = num(req.body.armsCm);

    if ([weightKg, bodyFatPct, waistCm, neckCm, hipCm, chestCm, armsCm].every((v) => v === null) && !req.file) {
      return res.status(400).json({ status: 'error', message: 'Enter at least one measurement or upload a progress photo.' });
    }
    const recordedAt = req.body.recordedAt ? new Date(req.body.recordedAt) : new Date();
    if (Number.isNaN(recordedAt.getTime())) {
      return res.status(400).json({ status: 'error', message: 'Invalid date' });
    }

    let photoUrl = '';
    let photoPublicId = '';
    if (req.file) {
      const { uploadToCloudinary } = require('../services/cloudinaryService');
      const uploaded = await uploadToCloudinary(req.file.buffer, 'progress-photos');
      photoUrl = uploaded.secure_url || uploaded.url || '';
      photoPublicId = uploaded.public_id || '';
    }

    const doc = await BodyMetric.create({
      user: req.member._id,
      recordedAt,
      weightKg,
      bodyFatPct,
      waistCm,
      neckCm,
      hipCm,
      chestCm,
      armsCm,
      photoUrl,
      photoPublicId,
      notes: String(req.body.notes || '').trim().slice(0, 300),
    });
    res.status(201).json({ status: 'success', data: doc });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ status: 'error', message: Object.values(error.errors).map((e) => e.message).join(', ') });
    }
    console.error('addMeasurement error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to save measurement' });
  }
};

exports.deleteMeasurement = async (req, res) => {
  try {
    const BodyMetric = require('../models/BodyMetric');
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid measurement ID' });
    }
    const deleted = await BodyMetric.findOneAndDelete({ _id: req.params.id, user: req.member._id });
    if (!deleted) {
      return res.status(404).json({ status: 'error', message: 'Measurement not found' });
    }
    if (deleted.photoPublicId) {
      const { deleteFromCloudinary } = require('../services/cloudinaryService');
      deleteFromCloudinary(deleted.photoPublicId).catch(() => {});
    }
    res.status(200).json({ status: 'success', message: 'Deleted' });
  } catch (error) {
    console.error('deleteMeasurement error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to delete measurement' });
  }
};

exports.getMemberStoreOrders = async (req, res) => {
  try {
    const StoreSale = require('../models/StoreSale');
    const orders = await StoreSale.find({
      member: req.member._id,
      orderStatus: { $ne: 'cancelled' },
    })
      .select('items totalAmount paidAmount balanceAmount paymentStatus saleDate')
      .populate('items.product', 'name')
      .sort({ saleDate: -1 })
      .limit(20)
      .lean();

    const totalDue = orders.reduce((sum, o) => sum + (Number(o.balanceAmount) || 0), 0);
    res.status(200).json({ status: 'success', data: { totalDue, orders } });
  } catch (error) {
    console.error('getMemberStoreOrders error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to load store orders' });
  }
};

exports.getMemberAiCoach = async (req, res) => {
  try {
    const BodyMetric = require('../models/BodyMetric');
    const MemberPlan = require('../models/MemberPlan');
    const { generateMemberAiInsight } = require('../services/aiCoachService');

    const todayIst = istDateString();
    const cutoff30 = new Date(Date.parse(`${todayIst}T00:00:00Z`) - 45 * 86400000).toISOString().slice(0, 10);

    const [metrics, attendanceDocs, activePlans] = await Promise.all([
      BodyMetric.find({ user: req.member._id }).sort({ recordedAt: -1 }).limit(12).lean(),
      Attendance.find({ userId: req.member._id, date: { $gte: cutoff30 } }).select('date').sort({ date: -1 }).lean(),
      MemberPlan.find({ user: req.member._id, isActive: true }).select('type name goal').lean(),
    ]);

    const result = await generateMemberAiInsight({
      member: req.member,
      metrics,
      attendanceDates: attendanceDocs.map((d) => d.date),
      activePlans,
      question: req.body?.question,
      history: Array.isArray(req.body?.history) ? req.body.history : [],
      todayIst,
    });

    res.status(200).json({ status: 'success', data: result });
  } catch (error) {
    console.error('getMemberAiCoach error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to generate coach insights' });
  }
};

exports.analyzeMemberMeal = async (req, res) => {
  try {
    const mealText = typeof req.body?.mealText === 'string' ? req.body.mealText.trim() : '';
    if (!mealText && !req.file) {
      return res.status(400).json({ status: 'error', message: 'Describe your meal or upload a meal photo.' });
    }

    const Product = require('../models/Product');
    const { analyzeMealWithAi } = require('../services/aiCoachService');
    const proteinTargetGrams = Math.max(40, Math.min(250, Number(req.body?.proteinTargetGrams) || 90));

    const storeSupplements = await Product.find({
      isActive: true,
      stock: { $gt: 0 },
      name: /whey|protein|creatine|bcaa|mass/i,
    })
      .select('name price')
      .limit(5)
      .lean();

    const result = await analyzeMealWithAi({
      mealText,
      imageBuffer: req.file?.buffer,
      imageMimeType: req.file?.mimetype,
      proteinTargetGrams,
      goal: req.member.fitnessGoal || 'maintain',
      storeSupplements,
    });

    res.status(200).json({ status: 'success', data: result });
  } catch (error) {
    console.error('analyzeMemberMeal error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to analyze meal' });
  }
};




