const jwt = require('jsonwebtoken');
const { istDaysLeft, istDateString, istTimeString, maskPhone } = require('../utils/formatters');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { uploadToCloudinary, deleteFromCloudinary, extractCloudinaryPublicId } = require('../services/cloudinaryService');

// In-memory set of SSE client response streams
const sseClients = new Set();

/**
 * Broadcast an event to all connected receptionist SSE streams
 */
const broadcastToReception = (eventData) => {
  const payload = `data: ${JSON.stringify(eventData)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch (err) {
      console.error('Error writing to SSE client:', err);
      sseClients.delete(client);
    }
  }
};

/**
 * SSE endpoint for Receptionist live feed (staff-only — see attendanceRoutes)
 */
exports.streamLiveAttendance = (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive'
  });

  // Send an initial ping to establish connection
  res.write(': connected\n\n');

  sseClients.add(res);

  // Send a heartbeat ping every 25 seconds to keep connection alive through proxies
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
};

const membershipStatus = (daysLeft) => (daysLeft < 0 ? 'expired' : daysLeft <= 7 ? 'expiring' : 'active');

const buildUserPayload = (user, daysLeft, status) => ({
  id: user._id,
  name: user.name,
  phone: maskPhone(user.phone),
  photo: user.photo,
  plan: user.plan,
  endDate: user.endDate,
  daysLeft,
  status,
  paymentStatus: user.paymentStatus,
  hasCustomPin: Boolean(user.hasCustomPin)
});

/**
 * Save today's punch. Two scans arriving together (double tap, kiosk + phone) both pass the
 * "already checked in?" lookup, and the second insert hits the unique {userId, date} index —
 * treat that as "already checked in" instead of returning a raw E11000 error.
 * Returns { punch, alreadyCheckedIn }.
 */
const savePunchOnce = async (fields) => {
  try {
    const punch = await new Attendance(fields).save();
    return { punch, alreadyCheckedIn: false };
  } catch (err) {
    if (err && err.code === 11000) {
      const punch = await Attendance.findOne({ userId: fields.userId, date: fields.date });
      if (punch) return { punch, alreadyCheckedIn: true };
    }
    throw err;
  }
};

/**
 * Short-lived token proving the kiosk just asked THIS member for a photo. The upload endpoint
 * is public, so it must not accept a bare userId (anyone could overwrite any member's photo).
 * No `id`/`role` claims, so protect/protectMember never accept it as a session.
 */
const PHOTO_TOKEN_TYP = 'checkin_photo';
const signPhotoToken = (userId) =>
  jwt.sign({ typ: PHOTO_TOKEN_TYP, sub: String(userId) }, process.env.JWT_SECRET, { expiresIn: '10m' });

const hasRealPhoto = (user) =>
  Boolean(user.photo && user.photo.trim() !== '' && !user.photo.includes('default-avatar'));

/**
 * Helper to resolve user by identifier:
 * 1. Direct MongoDB ID match
 * 2. Exact full phone or email match
 * 3. 4 to 10 digit phone suffix check (cascading 4 -> 5 -> 6 -> 10 digits on collision)
 */
// Only what check-in reads (status checks, photo check, payload, punch record)
const CHECKIN_FIELDS = '_id name phone photo plan endDate paymentStatus hasCustomPin isFrozen isDeleted';

const findMemberByIdentifier = async (identifier) => {
  const cleanId = String(identifier).trim();
  if (!cleanId) return null;

  // 1. Direct MongoDB ID
  if (cleanId.match(/^[0-9a-fA-F]{24}$/)) {
    const user = await User.findById(cleanId).select(CHECKIN_FIELDS).lean();
    if (user) return { user, matchedMethod: 'id' };
  }

  // 2. Full phone or email — only when the input could be one. A 4–9 digit PIN can't be a
  // full stored phone/email, so skip this query for the common kiosk case (was a wasted
  // round trip before every PIN lookup). Both lookups use indexes (phone, email unique).
  const looksLikeEmail = cleanId.includes('@');
  const looksLikeFullPhone = /^\+?[\d\s-]{10,}$/.test(cleanId);
  if (looksLikeEmail || looksLikeFullPhone) {
    const userByPhoneOrEmail = await User.findOne({
      ...(looksLikeEmail ? { email: cleanId.toLowerCase() } : { phone: cleanId }),
      isDeleted: { $ne: true }
    }).select(CHECKIN_FIELDS).lean();
    if (userByPhoneOrEmail) {
      return { user: userByPhoneOrEmail, matchedMethod: 'phone_or_email' };
    }
  }

  // 3. Cascading Phone Suffix Check (4 to 10 digits)
  if (/^\d{4,10}$/.test(cleanId)) {
    // Digits only (validated above). Allow spaces/dashes/+91 inside stored numbers
    // ("98765 43210", "+91-98765-43210") so the last N digits still match.
    // A suffix match can't use the phone index (an index helps prefixes, not endings), so
    // this scans members; limit(2) stops as soon as we know it's ambiguous.
    const phoneRegex = new RegExp(`${cleanId.split('').join('\\D*')}$`);
    const matchedUsers = await User.find({
      phone: { $regex: phoneRegex },
      isDeleted: { $ne: true }
    }).select(CHECKIN_FIELDS).limit(2).lean();

    if (matchedUsers.length === 1) {
      return { user: matchedUsers[0], matchedMethod: 'phone_suffix' };
    }

    if (matchedUsers.length > 1) {
      const currentLen = cleanId.length;

      // Already the full number and still ambiguous (same number saved twice in different
      // formats). Asking for 10 digits again would loop forever.
      if (currentLen >= 10) {
        return { ambiguous: true };
      }

      let nextRequiredLen;
      let promptMessage;
      if (currentLen === 4) {
        nextRequiredLen = 5;
        promptMessage = `Multiple members found with last 4 digits (${cleanId}). Please enter the last 5 digits of your phone number.`;
      } else if (currentLen === 5) {
        nextRequiredLen = 6;
        promptMessage = `Multiple members also match last 5 digits (${cleanId}). Please enter the last 6 digits of your phone number.`;
      } else {
        nextRequiredLen = 10;
        promptMessage = `Multiple members matched. Please enter your full 10-digit mobile number.`;
      }

      return {
        collision: true,
        currentLength: currentLen,
        requiredLength: nextRequiredLen,
        message: promptMessage
      };
    }
  }

  return null;
};

/**
 * Public Check-In (via Entrance QR or Kiosk)
 */
exports.publicCheckIn = async (req, res) => {
  try {
    const { identifier } = req.body;
    if (!identifier) {
      return res.status(400).json({ status: 'error', message: '4-digit PIN or Phone number is required' });
    }

    const lookupResult = await findMemberByIdentifier(identifier);
    if (!lookupResult) {
      return res.status(404).json({ status: 'error', message: 'Member not found. Please verify your PIN or Phone.' });
    }

    if (lookupResult.ambiguous) {
      return res.status(409).json({
        status: 'error',
        message: 'More than one member is registered with this phone number. Please check in at reception.'
      });
    }

    if (lookupResult.collision) {
      return res.status(409).json({
        status: 'collision',
        currentLength: lookupResult.currentLength,
        requiredLength: lookupResult.requiredLength,
        message: lookupResult.message
      });
    }

    const { user, matchedMethod } = lookupResult;

    // Check account status
    if (user.isDeleted) {
      return res.status(403).json({ status: 'error', message: 'Account is deleted. Please see reception.' });
    }
    if (user.isFrozen) {
      return res.status(403).json({ status: 'error', message: 'Membership is frozen. Please see reception.' });
    }

    // Check if member has a profile photo (required for visual reception verification on public kiosk)
    // If request comes from an authenticated receptionist/admin, don't block check-in on missing photo
    const isAdminRequest = Boolean(req.user && (req.user.role === 'admin' || req.user.role === 'receptionist'));
    if (!hasRealPhoto(user) && !isAdminRequest) {
      return res.status(200).json({
        status: 'photo_required',
        photoToken: signPhotoToken(user._id),
        name: user.name,
        message: 'A face photo is required for reception verification. Please snap a selfie.'
      });
    }

    const todayStr = istDateString();
    const daysLeft = istDaysLeft(user.endDate);
    const status = membershipStatus(daysLeft);
    const userPayload = buildUserPayload(user, daysLeft, status);
    // Staff see the full number; the public kiosk keeps the mask
    if (isAdminRequest) userPayload.phone = user.phone;

    const alreadyCheckedInResponse = (punch) => res.status(200).json({
      status: 'success',
      alreadyCheckedIn: true,
      message: `${user.name} is already checked in for today at ${istTimeString(punch.checkInTime)}`,
      user: userPayload,
      data: punch
    });

    // Check if already checked in today
    const existingPunch = await Attendance.findOne({ userId: user._id, date: todayStr });
    if (existingPunch) return alreadyCheckedInResponse(existingPunch);

    const { punch, alreadyCheckedIn } = await savePunchOnce({
      userId: user._id,
      userName: user.name,
      userPhone: user.phone,
      plan: user.plan,
      date: todayStr,
      checkInTime: new Date(),
      status,
      paymentStatus: user.paymentStatus || 'confirmed',
      // Admin-initiated punch from the dashboard is recorded as manual; public kiosk can't claim it
      method: (req.user && req.body?.method === 'manual_punch') ? 'manual_punch' : (matchedMethod === 'phone_suffix' ? 'pin' : 'qr_scan')
    });
    if (alreadyCheckedIn) return alreadyCheckedInResponse(punch);

    // Broadcast instant pop-up event to receptionist monitor
    broadcastToReception({
      type: 'CHECK_IN',
      user: { ...userPayload, phone: user.phone }, // staff-only stream: full number
      checkInTime: punch.checkInTime,
      status,
      method: punch.method
    });

    res.status(201).json({
      status: 'success',
      alreadyCheckedIn: false,
      message: `Welcome, ${user.name}! Check-in recorded.`,
      user: userPayload,
      data: punch
    });
  } catch (error) {
    console.error('Public check-in error:', error);
    res.status(500).json({ status: 'error', message: 'Check-in failed. Please try again or see reception.' });
  }
};

/**
 * Upload Missing Face Photo during Check-In
 * Requires the photoToken from a `photo_required` check-in response, and only fills in a
 * MISSING photo — an existing photo can only be changed by staff.
 */
exports.uploadCheckInPhoto = async (req, res) => {
  try {
    const { photoToken } = req.body;
    if (!photoToken || !req.file) {
      return res.status(400).json({ status: 'error', message: 'Photo and check-in session are required. Please check in again.' });
    }

    let userId;
    try {
      const decoded = jwt.verify(photoToken, process.env.JWT_SECRET);
      if (decoded.typ !== PHOTO_TOKEN_TYP || !decoded.sub) throw new Error('wrong token type');
      userId = decoded.sub;
    } catch {
      return res.status(401).json({ status: 'error', message: 'Check-in session expired. Please enter your number again.' });
    }

    const user = await User.findById(userId);
    if (!user || user.isDeleted) {
      return res.status(404).json({ status: 'error', message: 'Member not found' });
    }
    if (user.isFrozen) {
      return res.status(403).json({ status: 'error', message: 'Membership is frozen. Please see reception.' });
    }
    if (hasRealPhoto(user)) {
      return res.status(409).json({ status: 'error', message: 'A photo is already on file. Please check in again with your number.' });
    }

    // Upload compressed photo to Cloudinary as pendingPhoto (requires staff approval)
    const photoUrl = await uploadToCloudinary(req.file.buffer, req.file.mimetype, 'gym-users');
    if (user.pendingPhoto && user.pendingPhoto.includes('cloudinary.com')) {
      const oldId = extractCloudinaryPublicId(user.pendingPhoto);
      if (oldId) deleteFromCloudinary(oldId).catch(() => {});
    }
    user.pendingPhoto = photoUrl;
    await user.save();

    // Record today's attendance punch automatically after photo upload
    const istDate = istDateString();
    const daysLeft = istDaysLeft(user.endDate);
    const status = membershipStatus(daysLeft);

    let punch = await Attendance.findOne({ userId: user._id, date: istDate });
    let isNewPunch = false;
    if (!punch) {
      const saved = await savePunchOnce({
        userId: user._id,
        userName: user.name,
        userPhone: user.phone,
        plan: user.plan,
        date: istDate,
        checkInTime: new Date(),
        status,
        paymentStatus: user.paymentStatus || 'confirmed',
        method: 'photo_onboarding'
      });
      punch = saved.punch;
      isNewPunch = !saved.alreadyCheckedIn;
    }

    const userPayload = buildUserPayload(user, daysLeft, status);

    if (isNewPunch) {
      broadcastToReception({
        type: 'CHECK_IN',
        user: { ...userPayload, phone: user.phone }, // staff-only stream: full number
        checkInTime: punch.checkInTime,
        status
      });
    }

    broadcastToReception({
      type: 'PENDING_PHOTO',
      userId: String(user._id),
      userName: user.name,
      userPhone: user.phone,
      pendingPhoto: photoUrl
    });

    res.status(200).json({
      status: 'success',
      photoPendingApproval: true,
      message: `Photo submitted for ${user.name}! Please see reception to approve your photo.`,
      user: userPayload,
      data: punch
    });
  } catch (error) {
    console.error('Error in uploadCheckInPhoto:', error);
    res.status(500).json({ status: 'error', message: 'Photo upload failed. Please try again or see reception.' });
  }
};

// Every kiosk photo still waiting for staff. The live stream only announces new ones, so
// photos sent while the attendance screen was closed (or to another server instance)
// were never shown and stayed pending forever.
exports.listPendingPhotos = async (req, res) => {
  try {
    const users = await User.find({ pendingPhoto: { $nin: [null, ''] }, isDeleted: { $ne: true } })
      .select('name phone pendingPhoto')
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();
    res.status(200).json({
      status: 'success',
      data: users.map(u => ({ userId: String(u._id), userName: u.name, userPhone: u.phone, pendingPhoto: u.pendingPhoto }))
    });
  } catch (error) {
    console.error('Error in listPendingPhotos:', error);
    res.status(500).json({ status: 'error', message: 'Failed to load pending photos' });
  }
};

exports.approveCheckInPhoto = async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user || user.isDeleted) {
      return res.status(404).json({ status: 'error', message: 'Member not found' });
    }
    if (!user.pendingPhoto) {
      return res.status(400).json({ status: 'error', message: 'No pending photo to approve' });
    }
    user.photo = user.pendingPhoto;
    user.pendingPhoto = null;
    await user.save();
    require('./userController').invalidateUserCaches();
    res.status(200).json({ status: 'success', message: `Photo approved for ${user.name}.`, photo: user.photo });
  } catch (error) {
    console.error('Error in approveCheckInPhoto:', error);
    res.status(500).json({ status: 'error', message: 'Failed to approve photo' });
  }
};

exports.rejectCheckInPhoto = async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user || user.isDeleted) {
      return res.status(404).json({ status: 'error', message: 'Member not found' });
    }
    if (user.pendingPhoto && user.pendingPhoto.includes('cloudinary.com')) {
      const pid = extractCloudinaryPublicId(user.pendingPhoto);
      if (pid) deleteFromCloudinary(pid).catch(() => {});
    }
    user.pendingPhoto = null;
    await user.save();
    res.status(200).json({ status: 'success', message: `Pending photo rejected for ${user.name}.` });
  } catch (error) {
    console.error('Error in rejectCheckInPhoto:', error);
    res.status(500).json({ status: 'error', message: 'Failed to reject photo' });
  }
};

/**
 * Standard Admin Check-In
 */
exports.checkInMember = async (req, res) => {
  return exports.publicCheckIn(req, res);
};

/**
 * Get all check-ins for a specific date (defaults to today)
 */
exports.getDateAttendance = async (req, res) => {
  try {
    const todayIst = istDateString();
    const dateStr = req.query.date || todayIst;
    // Must be a plain YYYY-MM-DD string (an object like date[$ne]= would match every record)
    if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({ status: 'error', message: 'Invalid date. Expected YYYY-MM-DD' });
    }
    const isToday = dateStr === todayIst;

    const checkIns = await Attendance.find({ date: dateStr })
      .populate('userId', 'paymentStatus endDate plan photo')
      .sort({ checkInTime: -1 })
      .lean();

    // Today: show each member's CURRENT status so reception sees renewals/payments instantly.
    // Past dates: keep what was recorded at check-in — a member who was expired that day and
    // renewed later must still show as expired in the history.
    const enrichedCheckIns = !isToday ? checkIns : checkIns.map(item => {
      let liveStatus = item.status;
      let daysLeft = null;
      if (item.userId && item.userId.endDate) {
        daysLeft = istDaysLeft(item.userId.endDate);
        liveStatus = membershipStatus(daysLeft);
      }
      return {
        ...item,
        status: liveStatus,
        // Lifted so the polling fallback's live check-in card can show expiry + photo
        endDate: item.userId?.endDate || null,
        daysLeft,
        photo: item.userId?.photo || null,
        plan: item.userId?.plan || item.plan,
        paymentStatus: item.userId?.paymentStatus || item.paymentStatus || 'confirmed'
      };
    });

    res.status(200).json({
      status: 'success',
      date: dateStr,
      count: enrichedCheckIns.length,
      data: enrichedCheckIns
    });
  } catch (error) {
    console.error('Error fetching attendance:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

/**
 * Active, confirmed members who have not checked in for N+ days (default 7).
 */
exports.getAbsentMembers = async (req, res) => {
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
    const now = Date.now();
    const cutoff = new Date(now - days * 86400000);

    const lastPunches = await Attendance.aggregate([
      { $group: { _id: '$userId', lastCheckIn: { $max: '$checkInTime' } } }
    ]);
    const lastMap = new Map(lastPunches.map((p) => [String(p._id), p.lastCheckIn]));

    const userQuery = {
      isDeleted: { $ne: true },
      isFrozen: { $ne: true },
      paymentStatus: 'confirmed',
      endDate: { $gte: new Date() },
    };
    if (req.user && req.user.staffRole === 'trainer') {
      userQuery.assignedTrainer = req.user.id;
    }

    const activeUsers = await User.find(userQuery)
      .select('name phone plan endDate startDate originalJoinDate')
      .lean();

    const absent = [];
    for (const u of activeUsers) {
      const last = lastMap.get(String(u._id)) || null;
      const refDate = last || u.startDate || u.originalJoinDate;
      if (!refDate) continue;
      if (new Date(refDate) <= cutoff) {
        const daysAbsent = Math.floor((now - new Date(refDate).getTime()) / 86400000);
        absent.push({
          _id: u._id,
          name: u.name,
          phone: u.phone || '',
          plan: u.plan,
          endDate: u.endDate,
          lastCheckIn: last,
          daysAbsent,
        });
      }
    }

    absent.sort((a, b) => b.daysAbsent - a.daysAbsent);
    res.status(200).json({ status: 'success', days, count: absent.length, data: absent });
  } catch (error) {
    console.error('Error fetching absent members:', error);
    res.status(500).json({ status: 'error', message: 'Failed to load absent members' });
  }
};

/**
 * Birthdays today (IST) + workout milestones (25, 50, 100, 150, 200, 300, 500) hit today.
 */
exports.getTodayMilestones = async (req, res) => {
  try {
    const todayIst = istDateString();
    const [, mStr, dStr] = todayIst.split('-');
    const targetMonth = Number(mStr);
    const targetDay = Number(dStr);

    const usersWithDob = await User.find({
      isDeleted: { $ne: true },
      dob: { $ne: null },
    })
      .select('name phone dob')
      .lean();

    const birthdaysToday = usersWithDob.filter((u) => {
      const ist = istDateString(new Date(u.dob));
      const [, m, d] = ist.split('-').map(Number);
      return m === targetMonth && d === targetDay;
    });

    const MILESTONES = new Set([25, 50, 100, 150, 200, 300, 500]);
    const todayCheckIns = await Attendance.find({ date: todayIst }).select('userId').lean();
    let workoutMilestones = [];

    if (todayCheckIns.length > 0) {
      const todayIds = todayCheckIns.map((c) => c.userId);
      const totals = await Attendance.aggregate([
        { $match: { userId: { $in: todayIds } } },
        { $group: { _id: '$userId', total: { $sum: 1 } } },
      ]);
      const hitIds = totals.filter((t) => MILESTONES.has(t.total));
      if (hitIds.length > 0) {
        const hitUsers = await User.find({ _id: { $in: hitIds.map((h) => h._id) }, isDeleted: { $ne: true } })
          .select('name phone')
          .lean();
        const userMap = new Map(hitUsers.map((u) => [String(u._id), u]));
        workoutMilestones = hitIds
          .map((h) => {
            const u = userMap.get(String(h._id));
            return u ? { _id: u._id, name: u.name, phone: u.phone || '', totalWorkouts: h.total } : null;
          })
          .filter(Boolean);
      }
    }

    res.status(200).json({
      status: 'success',
      data: { birthdaysToday, workoutMilestones },
    });
  } catch (error) {
    console.error('Error fetching milestones:', error);
    res.status(500).json({ status: 'error', message: 'Failed to load celebrations' });
  }
};

/**
 * Get individual member attendance summary & monthly streak
 */
exports.getMemberAttendanceStats = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId || !/^[0-9a-fA-F]{24}$/.test(userId)) {
      return res.status(400).json({ status: 'error', message: 'Valid user ID is required' });
    }

    // IST month (UTC would count the first 5.5h of a month into the previous one)
    const currentMonth = istDateString().slice(0, 7);
    // Optional ?month=YYYY-MM for the admin calendar (defaults to the current IST month)
    const calendarMonth = req.query.month || currentMonth;
    if (typeof calendarMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(calendarMonth)) {
      return res.status(400).json({ status: 'error', message: 'Invalid month format. Expected YYYY-MM' });
    }

    // `date` is a 'YYYY-MM-DD' string: a range is index-friendly and exact for a month
    const monthRange = (m) => ({ $gte: `${m}-01`, $lte: `${m}-31` });
    const LOG_FIELDS = 'date checkInTime status method';

    const [totalPunches, monthPunches, recentLogs, monthLogs] = await Promise.all([
      Attendance.countDocuments({ userId }),
      Attendance.countDocuments({ userId, date: monthRange(currentMonth) }),
      Attendance.find({ userId })
        .select(LOG_FIELDS)
        .sort({ date: -1, checkInTime: -1 })
        .limit(30)
        .lean(),
      // Full month for the calendar, so older months are not cut off by the 30-row list
      Attendance.find({ userId, date: monthRange(calendarMonth) })
        .select(LOG_FIELDS)
        .sort({ date: 1 })
        .lean()
    ]);

    res.status(200).json({
      status: 'success',
      data: {
        totalDays: totalPunches,
        monthDays: monthPunches,
        recentLogs,
        calendarMonth,
        monthLogs
      }
    });
  } catch (error) {
    console.error('Error fetching member attendance stats:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

/**
 * Delete a specific attendance punch record (without affecting the user)
 */
exports.deletePunch = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !/^[0-9a-fA-F]{24}$/.test(id)) {
      return res.status(400).json({ status: 'error', message: 'Valid attendance ID is required' });
    }

    const punch = await Attendance.findById(id);
    if (!punch) {
      return res.status(404).json({ status: 'error', message: 'Attendance punch record not found' });
    }

    await Attendance.findByIdAndDelete(id);

    // Notify connected SSE reception monitors to refresh
    broadcastToReception({
      type: 'punch_deleted',
      attendanceId: id,
      userId: punch.userId,
      userName: punch.userName,
      date: punch.date
    });

    res.status(200).json({
      status: 'success',
      message: `Attendance punch for ${punch.userName} deleted successfully`
    });
  } catch (error) {
    console.error('Error deleting punch record:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

exports.broadcastToReception = broadcastToReception;
exports.savePunchOnce = savePunchOnce;
exports.buildUserPayload = buildUserPayload;
exports.membershipStatus = membershipStatus;
