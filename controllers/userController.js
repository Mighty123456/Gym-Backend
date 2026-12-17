const { istStartOfToday, istDaysLeft, computeSubscriptionStatus, istDaysBetween } = require('../utils/formatters');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const StoreSale = require('../models/StoreSale');
const { sendEmail, createRegistrationEmail, createPaymentConfirmationEmail, escapeHtml } = require('../services/emailService');
// Loaded on first use: pdfkit + fonts add ~0.8s to every serverless cold start
const generateReceipt = (...args) => require('../services/pdfService').generateReceipt(...args);
const { uploadToCloudinary, deleteFromCloudinary } = require('../services/cloudinaryService');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
// Note: email is sent via sendEmail() from emailService, not via transporter directly
const { sendWhatsAppText, formatPhoneE164 } = require('../services/whatsappService');
const { getBackendUrl, getFrontendUrl, getAssetUrl } = require('../config/urls');
const logger = require('../utils/logger');
const { runInBackground } = require('../utils/background');
const { normalizePhone, normalizeEmail, findContactConflict, conflictMessage } = require('../utils/contact');
const { isValidDuration } = require('../utils/membershipState');
const {
  getPlanAmount,
  getPlanAmountAsync,
  calculateDiscountedPrice,
  getPlanDisplayName,
  parsePlanMonths,
  addPlanDurationToDate,
  addMonthsToDate,
  planDurationLabel,
  isPurchasablePlanAsync,
  isValidPlan,
  formatIndianPrice
} = require('../utils/formatters');
const { clearMembershipHistoryCache } = require('../utils/cacheManager');

const { clearCache } = require('../middleware/cache');

let dashboardSummaryCache = { data: null, timestamp: 0 };
let dashboardStatsCache = { data: null, timestamp: 0 };
// Store balance per member/guest for the members list (was exports._balanceCache, which
// invalidateUserCaches never cleared, so balances stayed stale for up to 2 minutes)
let balanceCache = { data: null, timestamp: 0 };
const BALANCE_CACHE_TTL = 2 * 60 * 1000;
const CACHE_DURATION = 2 * 60 * 1000; // 2 minutes — shorter than Vercel's ~5min cold-start window

// Save with optimistic concurrency: fails if the member document changed since we
// read it (e.g. a double-clicked approve/renew running in parallel), so the same
// renewal can never be applied twice. Sends a 409 and returns false on conflict.
const saveUserGuarded = async (user, res) => {
  user.increment();
  try {
    await user.save();
    return true;
  } catch (err) {
    if (err && err.name === 'VersionError') {
      res.status(409).json({
        status: 'error',
        message: 'This member was just updated by another request. Please refresh and try again.'
      });
      return false;
    }
    throw err;
  }
};

const invalidateUserCaches = () => {
  dashboardSummaryCache = { data: null, timestamp: 0 };
  dashboardStatsCache = { data: null, timestamp: 0 };
  balanceCache = { data: null, timestamp: 0 };
  clearMembershipHistoryCache();
  // Clear the 30-second route cache middleware as well
  try {
    clearCache('/api/users/dashboard-summary');
    clearCache('/api/users/stats');
    clearCache();
  } catch (err) {
    console.error('Error clearing route response cache:', err);
  }
};

const syncTodayAttendance = async (userId, fields = {}) => {
  try {
    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());

    await Attendance.updateOne(
      { userId, date: todayIst },
      { $set: fields }
    );
  } catch (err) {
    logger.warn('Could not sync today attendance for user %s: %s', userId, err.message);
  }
};

exports.invalidateUserCaches = invalidateUserCaches;

const verifyRenewalJwt = (token) => {
  const renewalSecret = process.env.RENEWAL_JWT_SECRET || (process.env.JWT_SECRET + '_renewal');
  const decoded = jwt.verify(token, renewalSecret);
  if (!decoded || decoded.typ !== 'member_renewal' || !decoded.userId) {
    const err = new Error('Invalid renewal token');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  return decoded;
};

/**
 * One pass over non-deleted members producing every dashboard count. Shared by
 * getDashboardSummary and getDashboardStats (which used to run 10 separate
 * countDocuments, several with case-insensitive regexes, in 3 sequential rounds).
 */
const planIs = (regex, today) => ({
  $and: [
    { $regexMatch: { input: { $ifNull: ['$plan', ''] }, regex } },
    { $gte: ['$endDate', today] }
  ]
});
const countIf = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
const memberMetricsPipeline = (today, sevenDaysFromNow) => [
  { $match: { isDeleted: { $ne: true } } },
  { $project: { _id: 0, paymentStatus: 1, endDate: 1, plan: 1 } },
  {
    $group: {
      _id: null,
      total: { $sum: 1 },
      paid: countIf({ $eq: ['$paymentStatus', 'confirmed'] }),
      pending: countIf({ $eq: ['$paymentStatus', 'pending'] }),
      expired: countIf({ $lt: ['$endDate', today] }),
      monthly: countIf(planIs(/^1_?months?(_?plan)?$/i, today)),
      twoMonth: countIf(planIs(/^2_?months?(_?plan)?$/i, today)),
      threeMonth: countIf(planIs(/^3_?months?(_?plan)?$/i, today)),
      sixMonth: countIf(planIs(/^6_?months?(_?plan)?$/i, today)),
      yearly: countIf(planIs(/^(yearly|1_?years?|12_?months?)(_?plan)?$/i, today)),
      expiringSoon: countIf({ $and: [{ $gte: ['$endDate', today] }, { $lte: ['$endDate', sevenDaysFromNow] }] })
    }
  },
  { $project: { _id: 0 } }
];
const EMPTY_METRICS = {
  total: 0, paid: 0, pending: 0, expired: 0, monthly: 0, twoMonth: 0,
  threeMonth: 0, sixMonth: 0, yearly: 0, expiringSoon: 0
};

exports.getDashboardSummary = async (req, res) => {
  try {
    const now = Date.now();
    if (req.query.forceRefresh !== 'true' && dashboardSummaryCache.data && (now - dashboardSummaryCache.timestamp < CACHE_DURATION)) {
      return res.status(200).json({ status: 'success', data: dashboardSummaryCache.data, cached: true });
    }

    const today = istStartOfToday();
    // End of day 7 (IST), matching the client's daysLeft <= 7
    const sevenDaysFromNow = new Date(today.getTime() + 8 * 24 * 60 * 60 * 1000 - 1);

    const summary = await User.aggregate([
      {
        $facet: {
          metrics: memberMetricsPipeline(today, sevenDaysFromNow),
          revenue: [
            // Revenue should include deleted users who left, but exclude mistakes/duplicates
            { $match: { excludeFromRevenue: { $ne: true }, membershipHistory: { $exists: true, $ne: [] } } },
            { $unwind: '$membershipHistory' },
            { $match: { 'membershipHistory.paymentStatus': 'confirmed' } },
            {
              $group: {
                _id: null,
                totalRevenue: { $sum: '$membershipHistory.amount' }
              }
            }
          ]
        }
      }
    ]);

    const result = {
      ...EMPTY_METRICS,
      ...summary[0].metrics[0],
      totalRevenue: summary[0].revenue[0]?.totalRevenue || 0
    };

    dashboardSummaryCache = { data: result, timestamp: now };

    res.status(200).json({
      status: 'success',
      data: result
    });
  } catch (error) {
    logger.error('Error fetching dashboard summary: %s', error.message);
    res.status(500).json({
      status: 'error',
      message: 'Error fetching dashboard summary'
    });
  }
};

exports.getDashboardStats = async (req, res) => {
  try {
    const now = Date.now();
    if (req.query.forceRefresh !== 'true' && dashboardStatsCache.data && (now - dashboardStatsCache.timestamp < CACHE_DURATION)) {
      return res.status(200).json({ status: 'success', data: dashboardStatsCache.data, cached: true });
    }

    const today = istStartOfToday();
    // End of day 7 (IST), matching the client's daysLeft <= 7
    const sevenDaysFromNow = new Date(today.getTime() + 8 * 24 * 60 * 60 * 1000 - 1);

    // Single aggregation instead of 10 countDocuments in 3 sequential rounds
    const [metrics] = await User.aggregate(memberMetricsPipeline(today, sevenDaysFromNow));
    const result = { ...EMPTY_METRICS, ...(metrics || {}) };

    dashboardStatsCache = { data: result, timestamp: now };

    res.status(200).json({
      status: 'success',
      data: result
    });
  } catch (error) {
    logger.error('Error fetching dashboard stats: %s', error.message);
    res.status(500).json({
      status: 'error',
      message: 'Error fetching dashboard stats'
    });
  }
};

exports.register = async (req, res) => {
  try {
    console.log('Registration request received:', req.body);
    console.log('Uploaded file:', req.file);

    // Validate required fields (endDate is computed server-side from plan + startDate)
    const requiredFields = ['name', 'email', 'phone', 'gender', 'address', 'plan', 'startDate', 'paymentMethod'];
    const missingFields = requiredFields.filter(field => !req.body[field]);

    if (missingFields.length > 0) {
      console.log('Missing fields:', missingFields);
      return res.status(400).json({
        status: 'error',
        message: `Missing required fields: ${missingFields.join(', ')}`,
        details: {
          missingFields,
          receivedFields: Object.keys(req.body)
        }
      });
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(req.body.email)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid email format'
      });
    }

    // Validate phone format (10 digits)
    const phoneRegex = /^[0-9]{10}$/;
    if (!phoneRegex.test(req.body.phone)) {
      return res.status(400).json({
        status: 'error',
        message: 'Phone number must be 10 digits'
      });
    }

    // Validate gender
    if (!['Male', 'Female', 'Other'].includes(req.body.gender)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid gender. Must be Male, Female, or Other'
      });
    }

    // Validate plan type dynamically from active Settings pricing or standard list
    if (!req.body.plan || typeof req.body.plan !== 'string' || req.body.plan.trim() === '') {
      return res.status(400).json({
        status: 'error',
        message: 'Please select a valid membership plan.'
      });
    }

    // Validate payment method
    if (!['cash', 'online'].includes(req.body.paymentMethod)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid payment method. Must be either cash or online'
      });
    }

    // Handle photo upload
    let photoPath = null;
    if (req.file) {
      try {
        console.log('Processing photo upload for user:', req.body.name);
        console.log('File details:', {
          originalname: req.file.originalname,
          mimetype: req.file.mimetype,
          size: req.file.size
        });

        // Upload to Cloudinary
        photoPath = await uploadToCloudinary(req.file.buffer, req.file.mimetype);
        console.log('Photo uploaded to Cloudinary:', photoPath);
      } catch (uploadError) {
        console.error('Error uploading to Cloudinary:', uploadError);
        return res.status(500).json({
          status: 'error',
          message: uploadError.message || 'Error uploading photo',
          details: process.env.NODE_ENV === 'development' ? uploadError.stack : undefined
        });
      }
    } else {
      // Set default photo path
      photoPath = 'https://res.cloudinary.com/dovjfipbt/image/upload/v1744948014/default-avatar';
      console.log('Using default avatar:', photoPath);
    }

    // Validate plan
    const requestedPlan = req.body.plan;
    // Must be a priced plan with a real duration (any string used to be accepted: ₹0 price,
    // and endDate = startDate for unknown/day plans)
    if (!(await isPurchasablePlanAsync(requestedPlan))) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid plan selected. Unknown plans are not allowed.'
      });
    }
    const durationLabel = planDurationLabel(requestedPlan);

    // Format & validate start date
    const startDate = new Date(req.body.startDate || Date.now());
    if (isNaN(startDate.getTime())) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid start date format'
      });
    }

    // Secure Server Authority: month plans avoid day overflow; day plans add days
    const calculatedEndDate = addPlanDurationToDate(startDate, requestedPlan);

    const userData = {
      name: req.body.name,
      email: req.body.email.toLowerCase(),
      phone: req.body.phone,
      gender: req.body.gender,
      address: req.body.address,
      plan: requestedPlan,
      originalJoinDate: startDate,
      startDate: startDate,
      endDate: calculatedEndDate,
      paymentMethod: req.body.paymentMethod,
      paymentStatus: 'pending',
      photo: photoPath
    };

    console.log('Creating user with data:', userData);
    const user = new User(userData);

    // Lock in the price at the moment of registration applying server-side discount
    try {
      const priceCalculation = await calculateDiscountedPrice(requestedPlan);
      const lockedAmount = priceCalculation.finalPrice;
      user.membershipHistory = [{
        type: 'join',
        date: startDate,
        duration: durationLabel,
        amount: lockedAmount,
        paymentMode: req.body.paymentMethod,
        plan: requestedPlan,
        paymentStatus: 'pending', // will be flipped to 'confirmed' on approval
        offer: priceCalculation.appliedOffer || undefined
      }];
    } catch (priceErr) {
      // Without a history entry this payment would never count as revenue — fail loudly instead
      logger.error('Could not lock plan price at registration: %s', priceErr.message);
      return res.status(500).json({
        status: 'error',
        message: 'Could not calculate the plan price. Please try again.'
      });
    }

    await user.save();

    // Online payments: create the UPI order here, in the same request, so a payment failure
    // can't leave an orphaned pending member behind (the old flow made a second client call).
    let paymentData = null;
    // A ₹0 price (100% offer) has nothing to collect online; it is approved like cash
    if (req.body.paymentMethod === 'online' && user.membershipHistory[0].amount > 0) {
      try {
        const { createPayment } = require('../services/paymentService');
        const { payment } = await createPayment({
          userId: user._id,
          plan: requestedPlan,
          amount: user.membershipHistory[0].amount, // offer-aware price locked above
          kind: 'join',
          historyEntryId: user.membershipHistory[0]._id
        });
        paymentData = {
          orderId: payment.orderId,
          paymentId: payment._id,
          upiIntent: payment.upiIntent,
          qrImage: payment.qrImage,
          amount: payment.amount,
          currency: payment.currency,
          expiresAt: payment.expiresAt,
          status: payment.status
        };
      } catch (paymentError) {
        logger.error('Payment setup failed during registration, rolling back user %s: %s', user._id, paymentError.message);
        await User.deleteOne({ _id: user._id }).catch((e) =>
          logger.error('Rollback of user %s failed: %s', user._id, e.message)
        );
        return res.status(502).json({
          status: 'error',
          message: 'Could not set up online payment. Nothing was saved — please try again or choose cash.'
        });
      }
    }

    invalidateUserCaches();
    logger.info('User created successfully: %s (%s)', user.name, user._id);

    runInBackground('register welcome', async () => {
      try {
        await sendEmail({
          email: user.email,
          subject: 'Welcome to {{GYM_NAME}} - Registration Successful',
          html: createRegistrationEmail(user)
        });
        console.log('Welcome email sent successfully');
      } catch (emailError) {
        console.error('Error sending welcome email:', emailError);
      }
      try {
        const text = `Hi ${user.name}, welcome to {{GYM_NAME}}! Your plan ${user.plan} starts on ${new Date(user.startDate).toLocaleDateString('en-GB')} and ends on ${new Date(user.endDate).toLocaleDateString('en-GB')}.`;
        await sendWhatsAppText({ phone: user.phone, message: text });
      } catch (waError) {
        console.error('WhatsApp welcome message error:', waError);
      }
    });

    res.status(201).json({
      status: 'success',
      data: { user, payment: paymentData }
    });
  } catch (error) {
    console.error('Registration error:', error);

    // Handle duplicate email error
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern)[0];
      return res.status(400).json({
        status: 'error',
        message: `${field} already exists`,
        field: field
      });
    }

    // Handle validation errors
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        status: 'error',
        message: messages.join(', '),
        details: error.errors
      });
    }

    res.status(500).json({
      status: 'error',
      message: error.message || 'An error occurred during registration',
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
};

exports.approvePayment = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Guard against race conditions and double-approval
    if (user.paymentStatus === 'confirmed' && !user.pendingRenewal?.requestedPlan && !user.membershipHistory?.some(h => h.paymentStatus === 'pending')) {
      return res.status(200).json({
        status: 'success',
        message: 'Payment has already been confirmed.'
      });
    }

    // If there is a pending renewal request, apply it upon admin approval
    if (user.pendingRenewal?.requestedPlan) {
      user.plan = user.pendingRenewal.requestedPlan;
      user.startDate = user.pendingRenewal.requestedStartDate;
      user.endDate = user.pendingRenewal.calculatedEndDate;
      user.paymentMethod = user.pendingRenewal.paymentMethod || user.paymentMethod;

      user.renewals = user.renewals || [];
      user.renewals.push({
        plan: user.pendingRenewal.requestedPlan,
        startDate: user.pendingRenewal.requestedStartDate,
        endDate: user.pendingRenewal.calculatedEndDate,
        paymentMethod: user.pendingRenewal.paymentMethod || user.paymentMethod,
        renewedAt: new Date(),
        previousPlan: user.pendingRenewal.previousPlan,
        previousAmount: await getPlanAmountAsync(user.pendingRenewal.previousPlan),
        newAmount: user.pendingRenewal.amount
      });
      user.renewalCount = (user.renewalCount || 0) + 1;
      user.pendingRenewal = null;
    }

    // Confirm pending membership history entry (whether join or renewal).
    if (!user.membershipHistory) {
      user.membershipHistory = [];
    }

    // The newest pending entry is the payment being approved (.find took the oldest)
    const pendingEntry = [...user.membershipHistory].reverse().find(
      h => h.paymentStatus === 'pending'
    );

    if (pendingEntry) {
      // Confirm the existing entry — price stays exactly as locked at registration/renewal
      pendingEntry.paymentStatus = 'confirmed';
      pendingEntry.paidAt = pendingEntry.paidAt || new Date();
    } else {
      // Fallback for members with no pending entry
      const hasAnyConfirmed = user.membershipHistory.some(
        h => h.paymentStatus === 'confirmed'
      );
      if (!hasAnyConfirmed) {
        const fallbackAmount = await getPlanAmountAsync(user.plan);
        user.membershipHistory.push({
          type: 'join',
          date: user.startDate || new Date(),
          duration: planDurationLabel(user.plan) || '1',
          amount: fallbackAmount,
          paymentMode: user.paymentMethod || 'cash',
          plan: user.plan,
          paymentStatus: 'confirmed',
          paidAt: new Date() // revenue goes to the month it was approved/collected
        });
        logger.warn('No pending history entry found for user %s — created fallback confirmed entry.', user.name);
      }
    }

    // Confirm the user-level payment status and activate subscription if valid
    user.paymentStatus = 'confirmed';
    user.subscriptionStatus = computeSubscriptionStatus(user.endDate, { isFrozen: user.isFrozen });
    if (!(await saveUserGuarded(user, res))) return;

    // Close this member's open online membership orders as paid (no effects re-applied):
    // their payment page shows success, and a late webhook can't extend the plan again.
    try {
      const { settleOpenPaymentsManually } = require('../services/paymentService');
      await settleOpenPaymentsManually({ user: user._id, sale: null } /* null also matches a missing field */, 'approved_by_admin');
    } catch (e) {
      logger.error('Could not settle open payments for user %s: %s', user._id, e.message);
    }

    // Invalidate caches immediately so revenue and member stats reflect the approval
    invalidateUserCaches();
    await syncTodayAttendance(user._id, {
      status: user.subscriptionStatus || 'active',
      paymentStatus: 'confirmed',
      plan: user.plan
    });

    logger.info('Payment approved successfully for user: %s', user.name);

    // Return success to the client IMMEDIATELY so the UI doesn't hang
    // The PDF generation and Email/WhatsApp takes 5-30 seconds.
    res.status(200).json({
      status: 'success',
      message: 'Payment approved successfully. Receipt will be sent shortly.',
    });

    // Run PDF generation, Email, and WhatsApp in the background
    runInBackground('approvePayment notifications', async () => {
      try {
        // Generate receipt URL with graceful fallback
        let finalReceiptUrl = '';
        try {
          const receiptUrl = await generateReceipt(user);
          console.log('📄 Generated Receipt Endpoint for user %s: %s', user.name, receiptUrl);

          if (receiptUrl && typeof receiptUrl === 'string') {
            let emailBaseUrl = getBackendUrl();
            emailBaseUrl = (emailBaseUrl || '').trim();
            if (!emailBaseUrl.startsWith('http://') && !emailBaseUrl.startsWith('https://')) {
              emailBaseUrl = `https://${emailBaseUrl}`;
            }
            emailBaseUrl = emailBaseUrl.replace(/\/+$/, '');

            const vercelPreviewPattern = /-[a-z0-9]{7,}-[a-z0-9-]+\.vercel\.app/i;
            if (vercelPreviewPattern.test(emailBaseUrl)) {
              console.error('❌ BLOCKED: Attempted to use Vercel preview URL for email:', emailBaseUrl);
              emailBaseUrl = 'https://star-gym-backend.vercel.app';
            }

            const normalizedReceiptUrl = receiptUrl.startsWith('/') ? receiptUrl : `/${receiptUrl}`;
            finalReceiptUrl = `${emailBaseUrl}${normalizedReceiptUrl}`;
          }
        } catch (receiptErr) {
          console.error('⚠️ Receipt URL generation non-fatal error:', receiptErr.message);
        }

        const isRenewal = (user.membershipHistory && user.membershipHistory.length > 1) || (user.renewals && user.renewals.length > 0);

        // Send confirmation email with the professional Tax Invoice template
        if (user.email) {
          try {
            console.log(`📧 Dispatching payment approval email to member: ${user.email} (${user.name})`);
            const emailHtml = createPaymentConfirmationEmail(user, finalReceiptUrl);
            const mailResult = await sendEmail({
              email: user.email,
              subject: isRenewal ? '⭐ Renewal Confirmed - {{GYM_NAME}} Official Receipt' : '⭐ Payment Confirmed - {{GYM_NAME}} Official Receipt & Tax Invoice',
              html: emailHtml
            });
            console.log('✅ Payment approval email dispatched successfully to %s. MessageId: %s', user.email, mailResult?.messageId);
          } catch (emailError) {
            console.error('❌ Failed to send confirmation email to %s: %s', user.email, emailError.message);
          }
        } else {
          console.warn('⚠️ User %s has no email address. Skipping email confirmation.', user.name);
        }

        // WhatsApp confirmation
        if (user.phone) {
          try {
            const text = `Payment confirmed for your {{GYM_NAME}} ${getPlanDisplayName(user.plan)} plan. Start: ${new Date(user.startDate).toLocaleDateString('en-GB')}, End: ${new Date(user.endDate).toLocaleDateString('en-GB')}. Thank you! 💪`;
            await sendWhatsAppText({ phone: user.phone, message: text });
            console.log('✅ WhatsApp payment confirmation sent to %s', user.phone);
          } catch (waError) {
            console.error('WhatsApp payment confirm error:', waError.message);
          }
        }
      } catch (backgroundError) {
        console.error('❌ Background notification task encountered unexpected error:', backgroundError);
      }
    });
  } catch (error) {
    logger.error('Error approving payment: %s', error.message, { stack: error.stack });
    res.status(500).json({
      status: 'error',
      message: error.message
    });
  }
};

exports.getAllUsers = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 0;
    const skip = (page - 1) * limit;

    // Use limit 0 by default so frontend compatibility is maintained initially, but skip/limit is available when the frontend passes them.
    const query = { isDeleted: { $ne: true } };
    // Trainers only see the members assigned to them unless granted broader admin member sections.
    const trainerSections = req.user?.permissions?.sections || [];
    const trainerAllMembers = trainerSections.some((s) => ['dashboard', 'renewals', 'follow-ups', 'revenue', 'reports'].includes(s));
    if (req.user && req.user.staffRole === 'trainer' && !trainerAllMembers) query.assignedTrainer = req.user.id;

    const skipBalances = req.query.skipBalances === 'true';

    // Store balances per member/guest (short-lived cache; cleared by invalidateUserCaches)
    const loadBalanceMap = async () => {
      if (skipBalances) return {};
      const now = Date.now();
      if (balanceCache.data && (now - balanceCache.timestamp < BALANCE_CACHE_TTL)) {
        return balanceCache.data;
      }
      const balances = await StoreSale.aggregate([
        // Zero-balance sales add nothing to the sum, so skip them (same totals, fewer docs)
        { $match: { orderStatus: { $ne: 'cancelled' }, balanceAmount: { $ne: 0 } } },
        {
          $group: {
            _id: {
              $cond: [
                { $ne: ["$member", null] },
                "$member",
                { $concat: ["guest_", { $ifNull: ["$guestDetails.phone", "unknown"] }] }
              ]
            },
            totalBalance: { $sum: "$balanceAmount" }
          }
        }
      ]);
      const map = balances.reduce((acc, curr) => {
        acc[curr._id.toString()] = curr.totalBalance;
        return acc;
      }, {});
      balanceCache = { data: map, timestamp: now };
      return map;
    };

    // Fetch users - sorted alphabetically by name. Leave out fields the admin UI never reads
    // (and secrets: renewal nonce, PIN hash). membershipHistory/renewals/freezeHistory stay:
    // the member page, view modal and renewals screen render them from this list.
    let usersQuery = User.find(query)
      .select('-subscriptionHistory -renewalTokenNonce -pin') // pendingRenewal kept: Renewals screen lists/approves it
      .sort({ name: 1 });
    if (limit > 0) {
      usersQuery = usersQuery.skip(skip).limit(limit);
    }

    // Guest protein buyers are only shown on the first page
    const loadGuestSales = (page === 1 || limit === 0)
      ? StoreSale.find({
          member: null,
          orderStatus: { $ne: 'cancelled' },
          'items.categoryName': { $regex: /protein/i }
        })
          .select('guestDetails saleDate paymentMode')
          .sort({ saleDate: -1 })
          .lean()
      : Promise.resolve([]);

    // All independent → run together. Count only when paginating (limit 0 = everything,
    // so the total is just the number of rows returned).
    const [users, balanceMap, guestProteinSales, countedTotal] = await Promise.all([
      usersQuery.lean(),
      loadBalanceMap(),
      loadGuestSales,
      limit > 0 ? User.countDocuments(query) : Promise.resolve(null)
    ]);
    const totalUsers = countedTotal ?? users.length;

    const assetBaseUrl = getAssetUrl();
    const processedUsers = users.map(user => {
      const userObj = user;
      userObj.storeBalance = balanceMap[userObj._id.toString()] || 0;

      if (userObj.photo && userObj.photo.includes('cloudinary.com')) {
        // use as is
      } else if (userObj.photo && (userObj.photo.startsWith('/uploads/') || userObj.photo === '/default-avatar.png')) {
        userObj.photo = `${assetBaseUrl}${userObj.photo}`;
      }
      return userObj;
    });

    const guestUsersMap = new Map();
    guestProteinSales.forEach(sale => {
      const guest = sale.guestDetails;
      if (!guest || !guest.phone) return;

      const guestId = `guest_${guest.phone}`;
      if (!guestUsersMap.has(guestId)) {
        guestUsersMap.set(guestId, {
          _id: guestId,
          name: `${guest.name} (Guest)`,
          email: guest.email || '',
          phone: guest.phone,
          isProteinUser: true,
          isGuest: true, // Tag as guest
          plan: 'Non-Member Buyer',
          startDate: sale.saleDate,
          endDate: sale.saleDate,
          paymentMethod: sale.paymentMode,
          subscriptionStatus: 'active',
          paymentStatus: 'confirmed',
          storeBalance: balanceMap[guestId] || 0,
          photo: `${assetBaseUrl}/default-avatar.png`,
          originalJoinDate: sale.saleDate
        });
      }
    });

    const finalUsers = [...processedUsers, ...Array.from(guestUsersMap.values())];

    res.status(200).json({
      status: 'success',
      data: {
        users: finalUsers,
        pagination: {
          total: totalUsers,
          page: page,
          limit: limit,
          pages: limit > 0 ? Math.ceil(totalUsers / limit) : 1
        }
      }
    });
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({
      status: 'error',
      message: 'Error fetching users'
    });
  }
};

exports.updateUser = async (req, res) => {
  try {
    const allowedUpdates = ['name', 'email', 'phone', 'gender', 'dob', 'address', 'plan', 'startDate', 'endDate', 'paymentStatus', 'paymentMethod'];
    const updates = {};

    // Only include allowed fields that are present in the request
    for (const key of Object.keys(req.body)) {
      if (!allowedUpdates.includes(key) || req.body[key] === undefined) continue;
      if (key === 'phone') {
        const value = req.body.phone;
        // Only an explicit empty value clears the phone. A number is accepted as digits;
        // any other type (object/array/bool) is rejected instead of silently $unset-ing it.
        if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
          return res.status(400).json({ status: 'error', field: 'phone', message: 'Phone number must be a valid 10-digit mobile number.' });
        }
        const raw = value === null ? '' : String(value).trim();
        if (!raw) {
          updates.$unset = updates.$unset || {};
          updates.$unset.phone = 1;
          continue;
        }
        const phone = normalizePhone(raw);
        if (!phone) {
          return res.status(400).json({ status: 'error', field: 'phone', message: 'Phone number must be a valid 10-digit mobile number.' });
        }
        updates.phone = phone;
      } else if (key === 'email') {
        const email = normalizeEmail(req.body.email);
        if (!email) {
          return res.status(400).json({ status: 'error', field: 'email', message: 'Please enter a valid email address.' });
        }
        updates.email = email;
      } else if (key === 'dob') {
        if (!req.body.dob) {
          updates.dob = null;
        } else {
          const parsedDob = new Date(req.body.dob);
          if (Number.isNaN(parsedDob.getTime())) {
            return res.status(400).json({ status: 'error', field: 'dob', message: 'Invalid date of birth.' });
          }
          updates.dob = parsedDob;
        }
      } else {
        updates[key] = req.body[key];
      }
    }

    // Get the user first to check current values
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // No two members may share an email or phone number
    const conflict = await findContactConflict(User, {
      email: updates.email && updates.email !== user.email ? updates.email : null,
      phone: updates.phone && updates.phone !== user.phone ? updates.phone : null,
      excludeId: user._id
    });
    if (conflict) {
      return res.status(400).json({ status: 'error', field: conflict.field, message: conflictMessage(conflict) });
    }

    // Auto-calculate end date if start date is updated or plan is changed
    const plan = updates.plan || user.plan;
    if (updates.plan && updates.plan !== user.plan && !(await isPurchasablePlanAsync(updates.plan))) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid plan selected'
      });
    }
    if (updates.paymentStatus && !['pending', 'confirmed'].includes(updates.paymentStatus)) {
      return res.status(400).json({ status: 'error', message: 'Payment status must be pending or confirmed' });
    }
    // A waiting renewal request must go through Approve/Reject (that applies its plan and dates)
    if (updates.paymentStatus === 'confirmed' && user.pendingRenewal?.requestedPlan) {
      return res.status(409).json({
        status: 'error',
        message: 'This member has a renewal request waiting. Approve or reject it from the Renewals screen.'
      });
    }
    const startDate = updates.startDate ? new Date(updates.startDate) : new Date(user.startDate);

    // If start date is being updated or plan is being changed, recalculate end date safely
    if ((updates.startDate || updates.plan) && !updates.endDate) {
      if (startDate && !isNaN(startDate.getTime())) {
        // Day plans add days; month plans avoid day overflow (was months-only: null for day plans)
        updates.endDate = addPlanDurationToDate(startDate, plan);
      }
    }

    // If endDate is changed (explicitly or via calculation), update subscriptionStatus
    if (updates.endDate) {
      const end = new Date(updates.endDate);
      if (!isNaN(end.getTime())) {
        // Keeps 'frozen' for a frozen member (was overwritten with active/expired)
        updates.subscriptionStatus = computeSubscriptionStatus(end, { isFrozen: user.isFrozen });
      }
    }

    // If plan changed, do NOT rewrite an already confirmed payment history entry!
    // Only update the latest entry if it was still pending.
    const history = user.membershipHistory || [];
    const newestPending = [...history].reverse().find((h) => h.paymentStatus === 'pending');

    if (updates.plan && updates.plan !== user.plan) {
      if (newestPending) {
        // Re-price the unpaid entry with the same offer-aware price as registration/renewal
        // (was the base price, which dropped any offer)
        const priceCalculation = await calculateDiscountedPrice(updates.plan);
        newestPending.plan = updates.plan;
        newestPending.amount = priceCalculation.finalPrice;
        newestPending.offer = priceCalculation.appliedOffer || undefined;
        newestPending.duration = planDurationLabel(updates.plan);
        if (updates.paymentMethod) newestPending.paymentMode = updates.paymentMethod;
        updates.membershipHistory = history;
      } else {
        logger.info('Plan changed for user %s but there is no unpaid entry; confirmed payments are not rewritten.', user.name);
      }
    }

    // Payment status edits change revenue, so they act on the right entry and record when
    let confirmedByHand = false;
    if (updates.paymentStatus === 'confirmed' && newestPending) {
      newestPending.paymentStatus = 'confirmed';
      newestPending.paidAt = new Date(); // revenue goes to the month it was confirmed
      updates.membershipHistory = history;
      confirmedByHand = true;
    } else if (updates.paymentStatus === 'pending' && user.paymentStatus === 'confirmed') {
      const latest = history[history.length - 1];
      if (latest && latest.paymentStatus === 'confirmed') {
        latest.paymentStatus = 'pending';
        latest.paidAt = undefined;
        updates.membershipHistory = history;
        logger.warn('Admin marked the latest payment of user %s (₹%s) as pending again: it no longer counts as revenue.', user.name, latest.amount);
      }
    }

    // Update the user
    const updatedUser = await User.findByIdAndUpdate(
      req.params.id,
      updates,
      {
        new: true, // Return the updated document
        runValidators: true // Run model validators
      }
    );

    // Paid by hand: close this member's open online orders, or a late payment confirmation
    // would add a second confirmed entry for the same money
    if (updatedUser && confirmedByHand) {
      try {
        const { settleOpenPaymentsManually } = require('../services/paymentService');
        await settleOpenPaymentsManually({ user: updatedUser._id, sale: null }, 'confirmed_by_admin_edit');
      } catch (e) {
        logger.error('Could not settle open payments for user %s: %s', updatedUser._id, e.message);
      }
    }

    invalidateUserCaches();

    if (updatedUser) {
      const attFields = {};
      if (updates.subscriptionStatus) attFields.status = updates.subscriptionStatus;
      if (updates.plan) attFields.plan = updates.plan;
      if (updates.paymentStatus) attFields.paymentStatus = updates.paymentStatus;
      if (Object.keys(attFields).length > 0) {
        await syncTodayAttendance(updatedUser._id, attFields);
      }
    }

    res.status(200).json({
      status: 'success',
      data: {
        user: updatedUser
      }
    });
  } catch (error) {
    // Race: another member took this email/phone between our check and the save
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0] === 'phone' ? 'phone' : 'email';
      return res.status(400).json({ status: 'error', field, message: conflictMessage({ field, isDeleted: false }) });
    }
    logger.error('Update user failed', { message: error.message, stack: error.stack });
    res.status(500).json({
      status: 'error',
      message: error.message || 'Error updating user'
    });
  }
};

exports.deleteUser = async (req, res) => {
  try {
    const userId = req.params.id;
    const reason = (req.body?.reason === 'mistake' || req.query?.reason === 'mistake') ? 'mistake' : 'left';
    console.log('Attempting to delete user:', userId, 'reason:', reason);

    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Delete user's own photo from Cloudinary (never the shared default avatar)
    if (user.photo && user.photo.includes('cloudinary.com') && !/\/default-avatar(\.[a-z]+)?$/i.test(user.photo)) {
      try {
        // Extract public_id from the Cloudinary URL
        const urlParts = user.photo.split('/');
        const filename = urlParts[urlParts.length - 1].split('.')[0];
        const publicId = `gym-users/${filename}`;

        console.log('Attempting to delete photo from Cloudinary:', publicId);

        await deleteFromCloudinary(publicId);
        console.log('Successfully deleted photo from Cloudinary');
      } catch (photoError) {
        console.error('Error deleting photo from Cloudinary:', photoError);
        // Continue with user deletion even if photo deletion fails
      }
    }

    // Soft delete: Mark user as deleted; preserve revenue only when member left (not mistake/duplicate)
    user.isDeleted = true;
    user.deletedAt = new Date();
    user.excludeFromRevenue = reason === 'mistake';
    user.name = `[DELETED] ${user.name}`;
    const ts = Date.now();
    user.email = `deleted_${ts}_${user.email}`;
    // Members without a phone stay without one (was "deleted_<ts>_undefined")
    user.phone = user.phone ? `deleted_${ts}_${user.phone}` : undefined;
    user.photo = 'https://res.cloudinary.com/dovjfipbt/image/upload/v1/default-avatar';
    user.subscriptionStatus = 'expired';
    // Kill any outstanding renewal link and pending self-service request
    user.renewalTokenNonce = null;
    user.pendingRenewal = null;

    await user.save();
    await cancelOpenRenewalPayments(user._id, 'member_deleted').catch((e) =>
      logger.error('Could not cancel renewal payments for deleted user %s: %s', user._id, e.message)
    );
    invalidateUserCaches();
    console.log('User soft deleted successfully (revenue preserved):', userId);

    res.status(200).json({
      status: 'success',
      message: reason === 'mistake'
        ? 'Duplicate/mistake member deleted and excluded from revenue.'
        : 'User deleted successfully. Revenue data preserved for accounting purposes.'
    });
  } catch (error) {
    console.error('Error in deleteUser:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to delete user and associated files',
      error: error.message
    });
  }
};

exports.getUser = async (req, res, next) => {
  try {
    const user = await User.findById(req.params.userId).lean();

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    res.status(200).json({
      status: 'success',
      data: { user }
    });
  } catch (err) {
    res.status(500).json({
      status: 'error',
      message: err.message
    });
  }
};

exports.createTestUser = async (req, res) => {
  try {
    // Create test users with various expiry dates
    const testUsers = [
      {
        ...req.body,
        startDate: new Date(Date.now() - (25 * 24 * 60 * 60 * 1000)), // 25 days ago
        endDate: new Date(Date.now() + (5 * 24 * 60 * 60 * 1000)) // 5 days from now
      },
      {
        ...req.body,
        name: "Test Expired User",
        email: "expired@example.com",
        startDate: new Date(Date.now() - (35 * 24 * 60 * 60 * 1000)), // 35 days ago
        endDate: new Date(Date.now() - (5 * 24 * 60 * 60 * 1000)) // 5 days ago (expired)
      }
    ];

    const users = await User.create(testUsers);

    res.status(201).json({
      status: 'success',
      data: {
        users
      }
    });
  } catch (error) {
    console.error('Error creating test users:', error);
    res.status(500).json({
      status: 'error',
      message: error.message
    });
  }
};

// Add a cleanup function for test data
exports.cleanupTestUsers = async (req, res) => {
  try {
    await User.deleteMany({ email: { $in: ['test@example.com', 'expired@example.com'] } });
    res.status(200).json({
      status: 'success',
      message: 'Test users cleaned up'
    });
  } catch (error) {
    console.error('Error cleaning up test users:', error);
    res.status(500).json({
      status: 'error',
      message: error.message
    });
  }
};

exports.notifyExpiredMember = async (req, res) => {
  try {
    const { userId } = req.params;
    const { email, name } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Create renewal token with dedicated secret, typ claim, and nonce
    const renewalNonce = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    user.renewalTokenNonce = renewalNonce;
    await user.save();

    const renewalSecret = process.env.RENEWAL_JWT_SECRET || (process.env.JWT_SECRET + '_renewal');
    const renewalToken = jwt.sign(
      { userId: user._id.toString(), nonce: renewalNonce, typ: 'member_renewal' },
      renewalSecret,
      { expiresIn: '7d' }
    );

    // Use centralized frontend URL
    // Determine frontend URL based on request origin to support both local and hosted environments
    const origin = req.headers.origin;
    let frontendUrl = process.env.FRONTEND_URL || getFrontendUrl();

    // If request comes from a valid frontend origin (localhost or netlify), use it for the link
    if (origin && (origin.includes('localhost') || origin.includes('netlify.app') || origin.includes('vercel.app'))) {
      frontendUrl = origin.replace(/\/$/, ''); // Ensure no trailing slash
    }

    const renewalUrl = `${frontendUrl}/renew-membership/${renewalToken}`;


    // Send notification email
    try {
      let emailSent = false;
      let emailErrorMsg = null;
      try {
        await sendEmail({
          email: user.email,
          subject: 'Your {{GYM_NAME}} Membership Has Expired - Renew Now!',
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <h1 style="color: #333; text-align: center;">Membership Expired</h1>
              
              <div style="background-color: #f9f9f9; padding: 20px; border-radius: 8px;">
                <p>Dear ${escapeHtml(user.name)},</p>
                <p>We hope you've been enjoying your fitness journey with {{GYM_NAME}}! We noticed that your membership has expired on ${new Date(user.endDate).toLocaleDateString('en-GB')}.</p>
                
                <div style="background-color: #fff; padding: 15px; border-radius: 8px; margin: 20px 0;">
                  <h3 style="color: #333; margin-top: 0;">Your Membership Details:</h3>
                  <p><strong>Plan:</strong> ${escapeHtml(user.plan)}</p>
                  <p><strong>Start Date:</strong> ${new Date(user.startDate).toLocaleDateString('en-GB')}</p>
                  <p><strong>End Date:</strong> ${new Date(user.endDate).toLocaleDateString('en-GB')}</p>
                </div>

                <div style="text-align: center; margin: 30px 0;">
                  <a href="${renewalUrl}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">
                    Renew Membership
                  </a>
                </div>

                <p style="font-size: 14px; color: #666;">
                  This renewal link will expire in 7 days. If you have any questions, please don't hesitate to contact us.
                </p>
              </div>
            </div>
          `
        });
        emailSent = true;
      } catch (emailError) {
        console.error('Email sending error:', emailError);
        emailErrorMsg = emailError.message;
      }

      let waSent = false;
      if (user.phone) {
        try {
          const text = `Hi ${user.name}, your {{GYM_NAME}} membership expired on ${new Date(user.endDate).toLocaleDateString('en-GB')}. Renew here: ${renewalUrl}`;
          await sendWhatsAppText({ phone: user.phone, message: text });
          waSent = true;
        } catch (waError) {
          console.error('WhatsApp expired notify error:', waError);
        }
      }

      res.status(200).json({
        status: 'success',
        message: emailSent ? 'Notification sent successfully' : (waSent ? 'WhatsApp reminder sent (email delivery failed)' : 'Action completed, email delivery unavailable.'),
        emailSent,
        whatsappSent: waSent,
        emailError: emailErrorMsg
      });
    } catch (innerErr) {
      console.error('Inner error in notifyExpiredMember:', innerErr);
      res.status(500).json({ status: 'error', message: innerErr.message });
    }
  } catch (error) {
    console.error('Error in notifyExpiredMember:', error);
    res.status(500).json({
      status: 'error',
      message: 'Internal server error',
      error: error.message
    });
  }
};

exports.notifyExpiringMember = async (req, res) => {
  try {
    const { userId } = req.params;
    const { email, name } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Calculate days left
    const today = new Date();
    const endDate = new Date(user.endDate);
    const daysLeft = istDaysLeft(endDate);

    // Only send notification if subscription is expiring (7 days or less) and not expired
    if (daysLeft > 7 || daysLeft < 0) {
      return res.status(400).json({
        status: 'error',
        message: 'User subscription is not expiring (must be 7 days or less and not expired)'
      });
    }

    // Create renewal token with dedicated secret, typ claim, and nonce
    const renewalNonce = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    user.renewalTokenNonce = renewalNonce;
    await user.save();

    const renewalSecret = process.env.RENEWAL_JWT_SECRET || (process.env.JWT_SECRET + '_renewal');
    const renewalToken = jwt.sign(
      { userId: user._id.toString(), nonce: renewalNonce, typ: 'member_renewal' },
      renewalSecret,
      { expiresIn: '7d' }
    );

    // Use centralized frontend URL
    // Determine frontend URL based on request origin to support both local and hosted environments
    const origin = req.headers.origin;
    let frontendUrl = process.env.FRONTEND_URL || getFrontendUrl();

    // If request comes from a valid frontend origin (localhost or netlify), use it for the link
    if (origin && (origin.includes('localhost') || origin.includes('netlify.app') || origin.includes('vercel.app'))) {
      frontendUrl = origin.replace(/\/$/, ''); // Ensure no trailing slash
    }

    const renewalUrl = `${frontendUrl}/renew-membership/${renewalToken}`;


    // Send ONE email and the WhatsApp reminder in parallel. (Previously two different emails
    // were sent one after another, then WhatsApp — the member got duplicates and the admin
    // waited on all three.) They're still awaited: on serverless, work left running after
    // the response is sent can be frozen/killed, and the admin UI reports what was delivered.
    try {
      const emailPromise = sendEmail({
        email: user.email,
        subject: 'Your {{GYM_NAME}} Membership Expires Soon - Renew Now!',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
            <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
              <h1 style="color: #333; text-align: center; margin: 0;">⚠️ Membership Expiring Soon</h1>
              
              <div style="background-color: #fff3e0; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ff9800;">
                <p style="color: #444; font-size: 16px; margin: 0 0 15px 0;">Dear ${escapeHtml(user.name)},</p>
                <p style="color: #444; line-height: 1.5; margin: 0 0 20px 0;">We wanted to remind you that your {{GYM_NAME}} membership will expire in <strong>${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}</strong> on ${new Date(user.endDate).toLocaleDateString('en-GB')}.</p>
                
                <div style="background-color: #fff; padding: 15px; border-radius: 8px; margin: 20px 0;">
                  <h3 style="color: #333; margin-top: 0;">Your Membership Details:</h3>
                  <p style="margin: 8px 0; color: #666;"><strong>Plan:</strong> ${escapeHtml(user.plan)}</p>
                  <p style="margin: 8px 0; color: #666;"><strong>Start Date:</strong> ${new Date(user.startDate).toLocaleDateString('en-GB')}</p>
                  <p style="margin: 8px 0; color: #666;"><strong>End Date:</strong> ${new Date(user.endDate).toLocaleDateString('en-GB')}</p>
                  <p style="margin: 8px 0; color: #666;"><strong>Days Remaining:</strong> <span style="color: #ff9800; font-weight: bold;">${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}</span></p>
                </div>

                <div style="text-align: center; margin: 30px 0;">
                  <a href="${renewalUrl}" style="background: linear-gradient(135deg, #ff9800 0%, #f57c00 100%); color: white; padding: 12px 30px; text-decoration: none; border-radius: 25px; font-weight: bold; font-size: 16px; box-shadow: 0 4px 15px rgba(255, 152, 0, 0.4); display: inline-block; transition: all 0.3s ease;">
                    🔄 Renew Membership Now
                  </a>
                </div>

                <p style="font-size: 14px; color: #666; margin-top: 20px;">
                  Don't miss out on your fitness journey! Renew now to continue enjoying all {{GYM_NAME}} facilities and services.
                </p>
                <p style="font-size: 12px; color: #999; margin-top: 15px;">
                  This renewal link will expire in 7 days. If you have any questions, please don't hesitate to contact us.
                </p>
              </div>
              
              <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
                <p style="color: #666; margin-bottom: 5px;">Need help? Contact us:</p>
                <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
                <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
                <p style="color: #666; margin: 5px 0;">📧 Email: {{GYM_EMAIL}}</p>
              </div>
            </div>
          </div>
        `
      });
      const waPromise = user.phone
        ? sendWhatsAppText({
            phone: user.phone,
            message: `Hi ${user.name}, your {{GYM_NAME}} membership expires in ${daysLeft} days on ${new Date(user.endDate).toLocaleDateString('en-GB')}. Renew here: ${renewalUrl}`
          })
        : Promise.resolve(null);

      const [emailResult, waResult] = await Promise.allSettled([emailPromise, waPromise]);
      const emailSent = emailResult.status === 'fulfilled';
      const emailErrorMsg = emailSent ? null : (emailResult.reason && emailResult.reason.message) || 'Email failed';
      if (!emailSent) console.error('Email sending error in notifyExpiringMember:', emailResult.reason);
      const waSent = Boolean(user.phone) && waResult.status === 'fulfilled';
      if (user.phone && !waSent) console.error('WhatsApp expiring notify error:', waResult.reason);

      res.status(200).json({
        status: 'success',
        message: emailSent ? 'Expiry notification sent successfully' : (waSent ? 'WhatsApp reminder sent (email delivery failed)' : 'Action completed, email delivery unavailable.'),
        daysLeft: daysLeft,
        emailSent,
        whatsappSent: waSent,
        emailError: emailErrorMsg
      });
    } catch (innerErr) {
      console.error('Inner error in notifyExpiringMember:', innerErr);
      res.status(500).json({ status: 'error', message: innerErr.message });
    }
  } catch (error) {
    console.error('Error in notifyExpiringMember:', error);
    res.status(500).json({
      status: 'error',
      message: 'Internal server error',
      error: error.message
    });
  }
};

exports.verifyRenewalToken = async (req, res) => {
  try {
    const { token } = req.params;

    // Only accept genuine renewal tokens (no fallback to the shared JWT_SECRET)
    const decoded = verifyRenewalJwt(token);

    const user = await User.findById(decoded.userId)
      .select('name email plan endDate renewalTokenNonce')
      .lean();

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    if (user.isDeleted) {
      return res.status(404).json({ status: 'error', message: 'This membership no longer exists.' });
    }

    // Verify single-use nonce if present in token
    if (!decoded.nonce || !user.renewalTokenNonce || decoded.nonce !== user.renewalTokenNonce) {
      return res.status(401).json({
        status: 'error',
        message: 'This renewal link has already been used or expired. Please request a new one.'
      });
    }

    // Return user data without sensitive information
    res.status(200).json({
      status: 'success',
      user: {
        name: user.name,
        email: user.email,
        currentPlan: user.plan,
        endDate: user.endDate
      }
    });
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({
        status: 'error',
        message: 'Invalid or expired token'
      });
    }
    res.status(500).json({
      status: 'error',
      message: 'Error verifying token'
    });
  }
};

// Cancel a member's open renewal payment orders so a late webhook / confirmation can't
// apply a renewal that was rejected or superseded (markPaymentPaid skips 'cancelled').
const cancelOpenRenewalPayments = async (userId, reason) => {
  const Payment = require('../models/Payment');
  const result = await Payment.updateMany(
    {
      user: userId,
      status: { $in: ['created', 'failed', 'expired'] },
      $or: [{ kind: 'renewal' }, { 'meta.isRenewal': true }, { 'meta.type': 'renewal' }]
    },
    { $set: { status: 'cancelled', 'meta.cancelledReason': reason, 'meta.cancelledAt': new Date() } }
  );
  return result.modifiedCount || 0;
};

/**
 * Shared core of a member-initiated renewal request (emailed link OR member app).
 * Validates, stores user.pendingRenewal + a pending membershipHistory entry, creates the
 * UPI order for online payment, saves, notifies, and sends the HTTP response.
 * The admin still approves it in Renewals (cash) or the payment confirms it (online).
 */
const submitRenewalRequest = async (user, { plan, paymentMethod }, res, { fromLink = false } = {}) => {
  // All checks before the link is used up, so a rejected request can be retried
  if (!['cash', 'online'].includes(paymentMethod)) {
    return res.status(400).json({ status: 'error', message: 'Payment method must be cash or online' });
  }
  if (!(await isPurchasablePlanAsync(plan))) {
    return res.status(400).json({ status: 'error', message: 'Invalid plan selected' });
  }
  // One open request at a time: a second one used to overwrite pendingRenewal and leave a
  // stray pending entry (and a payable order) behind
  if (user.pendingRenewal?.requestedPlan) {
    return res.status(409).json({
      status: 'error',
      message: 'You already have a renewal request waiting for approval. Please contact the gym.'
    });
  }

  // Using any path to renew uses up the emailed link too (single-use)
  user.renewalTokenNonce = null;
  const durationLabel = planDurationLabel(plan);

  // Determine start date: if current membership is still active, start after existing endDate; otherwise today
  const now = new Date();
  const existingEnd = new Date(user.endDate);
  const calculatedStartDate = (!isNaN(existingEnd.getTime()) && existingEnd > now) ? new Date(existingEnd) : new Date(now);
  const calculatedEndDate = addPlanDurationToDate(calculatedStartDate, plan);

  const previousPlan = user.plan;
  const previousAmount = await getPlanAmountAsync(user.plan);
  const priceCalculation = await calculateDiscountedPrice(plan);
  const newAmount = priceCalculation.finalPrice;

  // If this is the first renewal, ensure originalJoinDate is preserved
  if (!user.originalJoinDate) {
    user.originalJoinDate = user.startDate;
  }

  // CRITICAL: Do NOT immediately overwrite active plan/dates. Store as pending renewal request.
  user.pendingRenewal = {
    requestedPlan: plan,
    requestedStartDate: calculatedStartDate,
    calculatedEndDate: calculatedEndDate,
    previousPlan: previousPlan,
    previousEndDate: user.endDate,
    amount: newAmount,
    paymentMethod: paymentMethod,
    orderId: null, // set below for online orders
    requestedAt: new Date()
  };

  // Add pending entry to membershipHistory so revenue & plan are tracked upon approval
  user.membershipHistory = user.membershipHistory || [];
  user.membershipHistory.push({
    type: 'renewal',
    date: calculatedStartDate,
    duration: durationLabel,
    amount: newAmount,
    paymentMode: paymentMethod,
    plan: plan,
    paymentStatus: 'pending',
    offer: priceCalculation.appliedOffer || undefined
  });
  const renewalEntry = user.membershipHistory[user.membershipHistory.length - 1];

  let paymentData = null;
  let createdPayment = null;

  // Online payment (nothing to collect for a ₹0 price: that request is approved like cash)
  if (paymentMethod === 'online' && newAmount > 0) {
    const { createPayment } = require('../services/paymentService');
    try {
      const { payment } = await createPayment({
        userId: user._id,
        plan: plan,
        amount: newAmount,
        kind: 'renewal',
        historyEntryId: renewalEntry._id
      });
      createdPayment = payment;
      user.pendingRenewal.orderId = payment.orderId;

      paymentData = {
        orderId: payment.orderId,
        paymentId: payment._id.toString(),
        upiIntent: payment.upiIntent,
        qrImage: payment.qrImage,
        amount: payment.amount,
        currency: payment.currency,
        expiresAt: payment.expiresAt,
        status: payment.status
      };
    } catch (paymentError) {
      // Nothing has been saved yet, so the request (and any renewal link) can be retried
      logger.error('Error creating payment for renewal (user %s): %s', user._id, paymentError.message);
      return res.status(502).json({
        status: 'error',
        message: fromLink
          ? 'Could not set up online payment. Your renewal link is still valid — please try again or choose cash.'
          : 'Could not set up online payment. Please try again or choose cash.'
      });
    }
  }

  // If the member can't be saved, the order must not stay payable on its own
  const cancelOrphanOrder = async () => {
    if (!createdPayment) return;
    const Payment = require('../models/Payment');
    await Payment.updateOne(
      { _id: createdPayment._id, status: 'created' },
      { $set: { status: 'cancelled', 'meta.cancelledReason': 'renewal_not_saved', 'meta.cancelledAt': new Date() } }
    ).catch((e) => logger.error('Could not cancel orphan renewal order %s: %s', createdPayment.orderId, e.message));
  };
  let saved;
  try {
    saved = await saveUserGuarded(user, res);
  } catch (saveErr) {
    await cancelOrphanOrder();
    throw saveErr;
  }
  if (!saved) { await cancelOrphanOrder(); return; }
  invalidateUserCaches();

  runInBackground('renewMembership notifications', async () => {
    // Send confirmation email
    await sendEmail({
      email: user.email,
      subject: 'Membership Renewal Request Received - {{GYM_NAME}}',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Renewal Request - {{GYM_NAME}}</title>
        </head>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
          <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
            <div style="text-align: center; margin-bottom: 30px;">
              <h1 style="color: #333; margin: 0;">Renewal Request Received! 🎉</h1>
              <p style="color: #666; margin-top: 10px;">Your {{GYM_NAME}} membership renewal is being processed</p>
            </div>

            <div style="margin-bottom: 30px;">
              <p style="color: #444; font-size: 16px;">Dear ${escapeHtml(user.name)},</p>
              <p style="color: #444; line-height: 1.5;">Thank you for choosing to continue your fitness journey with {{GYM_NAME}}! Your renewal request has been received and is pending approval.</p>
            </div>

            <div style="background-color: #f5f5f5; padding: 20px; border-radius: 8px; margin-bottom: 30px;">
              <h2 style="color: #333; margin-top: 0; font-size: 18px;">Renewal Details</h2>
              <table style="width: 100%; border-collapse: collapse;">
                <tr>
                  <td style="padding: 8px 0; color: #666;">Previous Plan:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">${getPlanDisplayName(previousPlan)}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">Previous Amount:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">₹${previousAmount.toLocaleString('en-IN')}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">New Plan:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">${getPlanDisplayName(plan)}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">New Amount:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">₹${newAmount.toLocaleString('en-IN')}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">Start Date:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">${new Date(calculatedStartDate).toLocaleDateString('en-GB')}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">End Date:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">${new Date(calculatedEndDate).toLocaleDateString('en-GB')}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">Payment Method:</td>
                  <td style="padding: 8px 0; color: #333; font-weight: bold;">${paymentMethod.charAt(0).toUpperCase() + paymentMethod.slice(1)}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 0; color: #666;">Status:</td>
                  <td style="padding: 8px 0; color: #ff9800; font-weight: bold;">Pending Approval</td>
                </tr>
              </table>
            </div>

            <div style="background-color: #fff3e0; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
              <p style="color: #f57c00; margin: 0;">⚠️ Important Note:</p>
              <p style="color: #666; margin: 10px 0 0 0;">Your membership will be activated once the payment is confirmed by our admin team. Please ensure your payment is completed as per the selected payment method.</p>
            </div>

            <div style="background-color: #e8f5e9; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
              <p style="color: #2e7d32; margin: 0;">✨ What's Next?</p>
              <ul style="color: #666; margin: 10px 0 0 0; padding-left: 20px;">
                <li>Complete your payment as per the selected method</li>
                <li>Wait for admin confirmation</li>
                <li>You'll receive another email once your renewal is approved</li>
                <li>Continue enjoying all {{GYM_NAME}} facilities</li>
              </ul>
            </div>
            
            <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
              <p style="color: #666; margin-bottom: 5px;">Need help? Contact us:</p>
              <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
              <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
              <p style="color: #666; margin: 5px 0;">📧 Email: {{GYM_EMAIL}}</p>
            </div>
          </div>
        </body>
        </html>
      `
    });
    // WhatsApp renewal received
    try {
      const text = `Hi ${user.name}, your {{GYM_NAME}} renewal request for ${getPlanDisplayName(plan)} has been received. Start: ${new Date(calculatedStartDate).toLocaleDateString('en-GB')}, End: ${new Date(calculatedEndDate).toLocaleDateString('en-GB')}.`;
      await sendWhatsAppText({ phone: user.phone, message: text });
    } catch (waError) {
      console.error('WhatsApp renewal message error:', waError);
    }
  });

  res.status(200).json({
    status: 'success',
    message: 'Renewal request submitted successfully',
    paymentData: paymentData,
    orderId: paymentData?.orderId || null
  });
};

exports.renewMembership = async (req, res) => {
  try {
    const { token } = req.params;
    // (A client-supplied orderId is no longer read: it let any order be attached to this member.)
    const { plan, paymentMethod } = req.body;

    // Only accept genuine renewal tokens (no fallback to the shared JWT_SECRET)
    const decoded = verifyRenewalJwt(token);

    const user = await User.findById(decoded.userId);
    if (!user || user.isDeleted) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Verify nonce
    if (!decoded.nonce || !user.renewalTokenNonce || decoded.nonce !== user.renewalTokenNonce) {
      return res.status(401).json({
        status: 'error',
        message: 'This renewal link has already been used. Please request a new one.'
      });
    }

    return await submitRenewalRequest(user, { plan, paymentMethod }, res, { fromLink: true });
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({
        status: 'error',
        message: 'Invalid or expired token'
      });
    }
    res.status(500).json({
      status: 'error',
      message: 'Error processing renewal request'
    });
  }
};

// ============================ MEMBER APP: in-app renewal ============================

// Renewal starts the day after the current plan ends (if still active), otherwise today
const renewalStartFor = (endDate) => {
  const now = new Date();
  const end = new Date(endDate);
  return (!isNaN(end.getTime()) && end > now) ? new Date(end) : new Date(now);
};

/**
 * GET /api/member/renewal-options
 * Plans with live prices (offers applied), dates each plan would cover, and any pending request.
 */
exports.memberRenewalOptions = async (req, res) => {
  try {
    const user = await User.findById(req.member._id).select('plan endDate isFrozen pendingRenewal isDeleted').lean();
    if (!user || user.isDeleted) return res.status(404).json({ status: 'error', message: 'Member not found' });

    const { getSettings } = require('../utils/formatters');
    const settings = await getSettings();
    const pricing = settings?.planPricing;
    const keys = pricing ? (typeof pricing.keys === 'function' ? [...pricing.keys()] : Object.keys(pricing)) : [];
    const startDate = renewalStartFor(user.endDate);

    const plans = [];
    for (const key of keys) {
      if (!(await isPurchasablePlanAsync(key))) continue;
      const basePrice = await getPlanAmountAsync(key);
      const { finalPrice, discount, appliedOffer } = await calculateDiscountedPrice(key);
      plans.push({
        plan: key,
        label: getPlanDisplayName(key),
        months: parsePlanMonths(key),
        basePrice,
        finalPrice,
        discount,
        offerName: appliedOffer?.name || null,
        startDate,
        endDate: addPlanDurationToDate(startDate, key),
        isCurrent: key === user.plan
      });
    }
    plans.sort((a, b) => (a.months || 0) - (b.months || 0));

    let pending = null;
    const pr = user.pendingRenewal;
    if (pr?.requestedPlan) {
      let orderStatus = null, orderExpiresAt = null;
      if (pr.orderId) {
        const Payment = require('../models/Payment');
        const order = await Payment.findOne({ orderId: pr.orderId }).select('status expiresAt').lean();
        orderStatus = order?.status || null;
        orderExpiresAt = order?.expiresAt || null;
      }
      pending = {
        plan: pr.requestedPlan,
        label: getPlanDisplayName(pr.requestedPlan),
        amount: pr.amount,
        paymentMethod: pr.paymentMethod,
        startDate: pr.requestedStartDate,
        endDate: pr.calculatedEndDate,
        requestedAt: pr.requestedAt,
        orderId: pr.orderId || null,
        orderStatus,
        // The UPI QR can still be paid only while the order is open and not expired
        canPayOnline: !!pr.orderId && orderStatus === 'created' && orderExpiresAt && new Date(orderExpiresAt) > new Date()
      };
    }

    res.set('Cache-Control', 'private, no-cache');
    res.status(200).json({
      status: 'success',
      data: {
        canRenew: !user.isFrozen && !pending,
        reason: user.isFrozen ? 'frozen' : pending ? 'pending' : null,
        currentPlan: user.plan,
        currentEndDate: user.endDate,
        plans,
        pending
      }
    });
  } catch (error) {
    logger.error('memberRenewalOptions: %s', error.message);
    res.status(500).json({ status: 'error', message: 'Could not load renewal options' });
  }
};

/**
 * POST /api/member/renew  { plan, paymentMethod: 'cash' | 'online' }
 * Same request as the emailed renewal link, but authenticated by the member's app session.
 */
exports.memberRenewMembership = async (req, res) => {
  try {
    const user = await User.findById(req.member._id);
    if (!user || user.isDeleted) return res.status(404).json({ status: 'error', message: 'Member not found' });
    if (user.isFrozen) {
      return res.status(409).json({ status: 'error', message: 'Your membership is paused. Please ask the gym to resume it before renewing.' });
    }
    const { plan, paymentMethod } = req.body || {};
    return await submitRenewalRequest(user, { plan, paymentMethod }, res, { fromLink: false });
  } catch (error) {
    logger.error('memberRenewMembership: %s', error.message);
    res.status(500).json({ status: 'error', message: 'Error processing renewal request' });
  }
};

exports.rejectRenewal = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // If there was a pending renewal, restore previous plan & dates
    if (user.pendingRenewal?.requestedPlan) {
      if (user.pendingRenewal.previousPlan) {
        user.plan = user.pendingRenewal.previousPlan;
      }
      if (user.pendingRenewal.previousEndDate) {
        user.endDate = user.pendingRenewal.previousEndDate;
      }
      user.pendingRenewal = null;
    }

    // Determine subscription status based on current active endDate
    user.subscriptionStatus = computeSubscriptionStatus(user.endDate, { isFrozen: user.isFrozen });

    // Cancel linked online orders first, so a late webhook can't reactivate this renewal
    const cancelledOrders = await cancelOpenRenewalPayments(user._id, 'renewal_rejected');
    if (cancelledOrders) logger.info('Cancelled %d renewal payment order(s) for rejected user %s', cancelledOrders, user._id);

    // Remove any pending renewal entry from membershipHistory
    if (user.membershipHistory && user.membershipHistory.length > 0) {
      user.membershipHistory = user.membershipHistory.filter(
        h => !(h.type === 'renewal' && h.paymentStatus === 'pending')
      );
    }

    if (!(await saveUserGuarded(user, res))) return;
    invalidateUserCaches();

    runInBackground('rejectRenewal notifications', async () => {
      // Send rejection email
      await sendEmail({
        email: user.email,
        subject: 'Membership Renewal Request Rejected - {{GYM_NAME}}',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h1 style="color: #333; text-align: center;">Renewal Request Rejected</h1>
            
            <div style="background-color: #f9f9f9; padding: 20px; border-radius: 8px;">
              <p>Dear ${escapeHtml(user.name)},</p>
              <p>We regret to inform you that your membership renewal request has been rejected.</p>
              
              <div style="background-color: #fff; padding: 15px; border-radius: 8px; margin: 20px 0;">
                <h3>Membership Details:</h3>
                <p><strong>Current Plan:</strong> ${escapeHtml(user.plan)}</p>
                <p><strong>End Date:</strong> ${new Date(user.endDate).toLocaleDateString('en-GB')}</p>
              </div>
              
              <p style="font-size: 14px; color: #666; margin-top: 20px;">
                If you have any questions or concerns, please contact our support team.
              </p>
            </div>
          </div>
        `
      });
      // WhatsApp rejection notice
      try {
        const text = `Hi ${user.name}, your {{GYM_NAME}} renewal request was rejected. Please contact support if you have questions.`;
        await sendWhatsAppText({ phone: user.phone, message: text });
      } catch (waError) {
        console.error('WhatsApp renewal reject error:', waError);
      }
    });

    res.status(200).json({
      status: 'success',
      message: 'Renewal request rejected successfully'
    });
  } catch (error) {
    console.error('Error rejecting renewal:', error);
    res.status(500).json({
      status: 'error',
      message: 'Error rejecting renewal request'
    });
  }
};

exports.addMembershipHistory = async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      type,
      date,
      duration,
      amount,
      paymentMode,
      plan,
      paymentStatus,
      transactionId,
      notes
    } = req.body;

    // Validate required fields
    if (!type || !date || !duration || amount === undefined || amount === '' || !paymentMode || !plan) {
      return res.status(400).json({
        status: 'error',
        message: 'Missing required fields for membership history'
      });
    }
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount < 0) {
      return res.status(400).json({ status: 'error', message: 'Amount must be a number of 0 or more' });
    }
    if (!['join', 'renewal'].includes(type) || !['cash', 'online'].includes(paymentMode) ||
        (paymentStatus && !['pending', 'confirmed'].includes(paymentStatus))) {
      return res.status(400).json({ status: 'error', message: 'Invalid type, payment mode or payment status' });
    }
    if (isNaN(new Date(date).getTime())) {
      return res.status(400).json({ status: 'error', message: 'Invalid date' });
    }

    const entryDuration = planDurationLabel(plan) || String(duration).trim();
    if (!isValidDuration(entryDuration)) {
      return res.status(400).json({ status: 'error', message: 'Duration must be months (e.g. "3") or days (e.g. "15d")' });
    }

    // Find the user
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Initialize membershipHistory array if it doesn't exist
    if (!user.membershipHistory) {
      user.membershipHistory = [];
    }

    // Add the membership history entry
    const membershipEntry = {
      type,
      date: new Date(date),
      // Prefer the plan's real duration; keep the admin's value for plans we can't parse
      duration: entryDuration,
      amount: numericAmount,
      paymentMode,
      plan,
      paymentStatus: paymentStatus || 'pending',
      // Confirmed entries need paidAt or revenue screens may file them under the wrong month
      paidAt: (paymentStatus === 'confirmed') ? new Date() : undefined,
      transactionId,
      notes
    };
    user.membershipHistory.push(membershipEntry);

    // Update user's current plan and dates if it's a new membership or renewal
    if (type === 'join' || type === 'renewal') {
      user.plan = plan;
      user.startDate = new Date(date);

      // End date from the plan when we know it (day plans included); else the admin's months
      user.endDate = planDurationLabel(plan)
        ? addPlanDurationToDate(date, plan)
        : addMonthsToDate(date, parseInt(duration, 10) || 1);
      user.subscriptionStatus = computeSubscriptionStatus(user.endDate, { isFrozen: user.isFrozen });

      user.paymentMethod = paymentMode;
      // Only a status the admin actually gave changes the member's status (an entry added
      // without one used to flip a paid member back to 'pending')
      if (paymentStatus) user.paymentStatus = paymentStatus;
    }

    // Save the user
    if (!(await saveUserGuarded(user, res))) return;
    invalidateUserCaches();

    res.status(200).json({
      status: 'success',
      data: {
        membershipHistory: user.membershipHistory,
        currentPlan: {
          plan: user.plan,
          startDate: user.startDate,
          endDate: user.endDate,
          paymentMethod: user.paymentMethod,
          paymentStatus: user.paymentStatus
        }
      }
    });
  } catch (error) {
    console.error('Error adding membership history:', error);
    res.status(500).json({
      status: 'error',
      message: error.message || 'Error adding membership history'
    });
  }
};

// Admin-side renewal: when user fails to renew from mail, admin can renew on their behalf
exports.adminRenewMembership = async (req, res) => {
  try {
    const { userId } = req.params;
    const { plan, paymentMethod, manualStartDate } = req.body;

    if (!plan || !paymentMethod) {
      return res.status(400).json({
        status: 'error',
        message: 'Plan and payment method are required'
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Reject an accidental repeat (double-click / retry) of the same renewal
    const lastRenewal = user.renewals && user.renewals[user.renewals.length - 1];
    if (lastRenewal && lastRenewal.plan === plan && lastRenewal.renewedAt &&
        Date.now() - new Date(lastRenewal.renewedAt).getTime() < 30 * 1000) {
      return res.status(409).json({
        status: 'error',
        message: 'This member was already renewed with this plan a moment ago.'
      });
    }

    // Store previous plan details
    const previousPlan = user.plan;
    const previousAmount = await getPlanAmountAsync(user.plan);
    // Same offer-aware price as self-service renewals and registration
    const priceCalculation = await calculateDiscountedPrice(plan);
    const newAmount = priceCalculation.finalPrice;

    // If this is the first renewal, set the originalJoinDate
    if (!user.originalJoinDate) {
      user.originalJoinDate = user.startDate;
    }

    // Calculate new start and end dates
    const now = new Date();
    const currentEndDate = new Date(user.endDate);
    // If admin provided a manual start date, use it; otherwise auto-calculate
    let newStartDate;
    let overlapWarning = null;
    if (manualStartDate) {
      newStartDate = new Date(manualStartDate);
      // Normalize to start of day in local time to avoid timezone drift
      newStartDate.setHours(0, 0, 0, 0);
      if (currentEndDate > now && newStartDate < currentEndDate) {
        overlapWarning = 'Selected start date overlaps the active plan and shortened its remaining days.';
      }
    } else {
      // If membership hasn't expired yet, start from current end date; otherwise start from today
      newStartDate = currentEndDate > now ? currentEndDate : now;
    }
    if (!(await isPurchasablePlanAsync(plan))) {
      return res.status(400).json({ status: 'error', message: 'Invalid plan selected' });
    }
    if (!['cash', 'online'].includes(paymentMethod)) {
      return res.status(400).json({ status: 'error', message: 'Payment method must be cash or online' });
    }
    const durationLabel = planDurationLabel(plan);
    const newEndDate = addPlanDurationToDate(newStartDate, plan);

    // Update user's membership details
    user.plan = plan;
    user.startDate = newStartDate;
    user.endDate = newEndDate;
    user.paymentMethod = paymentMethod;
    user.paymentStatus = 'confirmed'; // Admin-approved, so directly confirmed
    user.subscriptionStatus = 'active';

    // A renewal ends any freeze (otherwise isFrozen stays true on an 'active' member)
    if (user.isFrozen) {
      user.freezeHistory = user.freezeHistory || [];
      if (user.frozenAt) {
        user.freezeHistory.push({
          frozenAt: user.frozenAt,
          resumedAt: now,
          daysFrozen: Math.max(0, Math.round((now - new Date(user.frozenAt)) / 86400000)),
          reason: user.freezeReason,
          originalEndDate: currentEndDate,
          newEndDate: newEndDate
        });
      }
      user.isFrozen = false;
      user.frozenAt = undefined;
      user.freezeReason = undefined;
    }

    // This admin renewal supersedes any self-service request still waiting for approval
    if (user.pendingRenewal?.requestedPlan) {
      user.pendingRenewal = null;
      user.membershipHistory = (user.membershipHistory || []).filter(
        h => !(h.type === 'renewal' && h.paymentStatus === 'pending')
      );
      await cancelOpenRenewalPayments(user._id, 'superseded_by_admin_renewal');
    }

    // Log this renewal in the renewals array
    user.renewals = user.renewals || [];
    user.renewals.push({
      plan,
      startDate: newStartDate,
      endDate: newEndDate,
      paymentMethod,
      renewedAt: new Date(),
      previousPlan,
      previousAmount,
      newAmount
    });

    // Increment renewal count
    user.renewalCount = (user.renewalCount || 0) + 1;

    // Add to membershipHistory for revenue tracking
    if (!user.membershipHistory) {
      user.membershipHistory = [];
    }
    user.membershipHistory.push({
      type: 'renewal',
      date: newStartDate,
      duration: durationLabel,
      amount: newAmount,
      paymentMode: paymentMethod,
      plan: plan,
      paymentStatus: 'confirmed',
      paidAt: new Date(),
      offer: priceCalculation.appliedOffer || undefined
    });

    if (!(await saveUserGuarded(user, res))) return;
    invalidateUserCaches();
    await syncTodayAttendance(user._id, {
      status: 'active',
      paymentStatus: 'confirmed',
      plan: user.plan
    });

    console.log(`Admin renewed membership for user ${user.name} (${userId}): ${previousPlan} -> ${plan}, renewalCount: ${user.renewalCount}`);

    // Return success to the client immediately so UI doesn't hang
    res.status(200).json({
      status: 'success',
      message: 'Membership renewed successfully',
      data: {
        user: user
      },
      ...(overlapWarning ? { warning: overlapWarning } : {})
    });

    // Run PDF generation, Email, and WhatsApp in the background
    runInBackground('adminRenewMembership notifications', async () => {
      try {
        // Generate receipt and send confirmation email
        let finalReceiptUrl = '';
        try {
          const receiptUrl = await generateReceipt(user);
          if (receiptUrl && typeof receiptUrl === 'string') {
            let emailBaseUrl = getBackendUrl();
            emailBaseUrl = emailBaseUrl.trim();
            if (!emailBaseUrl.startsWith('http://') && !emailBaseUrl.startsWith('https://')) {
              emailBaseUrl = `https://${emailBaseUrl}`;
            }
            emailBaseUrl = emailBaseUrl.replace(/\/+$/, '');

            const vercelPreviewPattern = /-[a-z0-9]{7,}-[a-z0-9-]+\.vercel\.app/i;
            if (vercelPreviewPattern.test(emailBaseUrl)) {
              emailBaseUrl = 'https://star-gym-backend.vercel.app';
            }

            const normalizedReceiptUrl = receiptUrl.startsWith('/') ? receiptUrl : `/${receiptUrl}`;
            finalReceiptUrl = `${emailBaseUrl}${normalizedReceiptUrl}`;
            console.log('✅ Admin renewal receipt URL:', finalReceiptUrl);
          }
        } catch (receiptError) {
          console.error('Error generating receipt for admin renewal:', receiptError);
        }

        // Send confirmation email to user
        try {
          await sendEmail({
            email: user.email,
            subject: 'Membership Renewed - {{GYM_NAME}}',
            html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
              <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                <h1 style="color: #333; text-align: center; margin: 0;">Membership Renewed! 🎉</h1>
                <p style="color: #666; text-align: center; margin: 10px 0 30px 0;">Your {{GYM_NAME}} membership has been renewed successfully</p>
                
                <div style="background-color: #f9f9f9; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
                  <p style="color: #444; font-size: 16px; margin: 0 0 15px 0;">Dear ${escapeHtml(user.name)},</p>
                  <p style="color: #444; line-height: 1.5; margin: 0 0 20px 0;">Great news! Your membership has been renewed by the admin. Here are your updated membership details:</p>
                  
                  <div style="background-color: #fff; padding: 15px; border-radius: 8px; margin: 20px 0;">
                    <h3 style="color: #333; margin: 0 0 15px 0;">Renewal Details:</h3>
                    <table style="width: 100%; border-collapse: collapse;">
                      <tr>
                        <td style="padding: 8px 0; color: #666;">Previous Plan:</td>
                        <td style="padding: 8px 0; color: #333; font-weight: bold;">${getPlanDisplayName(previousPlan)}</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">New Plan:</td>
                        <td style="padding: 8px 0; color: #4caf50; font-weight: bold;">${getPlanDisplayName(plan)}</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">Amount:</td>
                        <td style="padding: 8px 0; color: #333; font-weight: bold;">${formatIndianPrice(newAmount)}</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">Start Date:</td>
                        <td style="padding: 8px 0; color: #333; font-weight: bold;">${new Date(newStartDate).toLocaleDateString('en-GB')}</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">End Date:</td>
                        <td style="padding: 8px 0; color: #333; font-weight: bold;">${new Date(newEndDate).toLocaleDateString('en-GB')}</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">Payment Method:</td>
                        <td style="padding: 8px 0; color: #333; font-weight: bold;">${paymentMethod === 'online' ? 'Online Payment' : 'Cash Payment'}</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">Payment Status:</td>
                        <td style="padding: 8px 0; color: #4caf50; font-weight: bold;">Confirmed ✓</td>
                      </tr>
                      <tr>
                        <td style="padding: 8px 0; color: #666;">Total Renewals:</td>
                        <td style="padding: 8px 0; color: #7c3aed; font-weight: bold;">${user.renewalCount}</td>
                      </tr>
                    </table>
                  </div>
                  
                  ${finalReceiptUrl ? `
                  <div style="text-align: center; margin: 30px 0; padding: 20px; background-color: #f8f9fa; border-radius: 10px; border: 2px dashed #dee2e6;">
                    <h3 style="color: #333; margin: 0 0 15px 0; font-size: 18px;">📄 Your Payment Receipt</h3>
                    <p style="color: #666; margin: 0 0 20px 0; font-size: 14px;">Download your official payment receipt for your records</p>
                    <a href="${finalReceiptUrl.replace(/"/g, '&quot;')}" 
                       target="_blank"
                       rel="noopener noreferrer"
                       style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 12px 30px; text-decoration: none; border-radius: 25px; font-weight: bold; font-size: 16px; box-shadow: 0 4px 15px rgba(102, 126, 234, 0.4);">
                      📥 Download Receipt
                    </a>
                    <p style="color: #999; margin: 15px 0 0 0; font-size: 12px;">Keep this receipt safe for your records</p>
                  </div>
                  ` : ''}
                  
                  <p style="font-size: 14px; color: #666; margin-top: 20px; text-align: center;">
                    Thank you for continuing your fitness journey with {{GYM_NAME}}! 💪
                  </p>
                </div>
                
                <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
                  <p style="color: #666; margin-bottom: 5px;">Need help? Contact us:</p>
                  <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
                  <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
                  <p style="color: #666; margin: 5px 0;">📧 Email: {{GYM_EMAIL}}</p>
                </div>
              </div>
            </div>
            `
          });
          console.log('✅ Admin renewal confirmation email sent to:', user.email);
        } catch (emailError) {
          console.error('Error sending admin renewal email:', emailError);
        }

        // WhatsApp notification
        try {
          const text = `Hi ${user.name}, your {{GYM_NAME}} membership has been renewed! Plan: ${getPlanDisplayName(plan)}, Start: ${new Date(newStartDate).toLocaleDateString('en-GB')}, End: ${new Date(newEndDate).toLocaleDateString('en-GB')}. Amount: ${formatIndianPrice(newAmount)}. Renewal #${user.renewalCount}. Thank you! 💪`;
          await sendWhatsAppText({ phone: user.phone, message: text });
        } catch (waError) {
          console.error('WhatsApp admin renewal notify error:', waError);
        }
      } catch (backgroundError) {
        console.error('Background receipt/notification task failed:', backgroundError);
      }
    });
  } catch (error) {
    console.error('Error in admin renewal:', error);
    res.status(500).json({
      status: 'error',
      message: error.message || 'Error renewing membership'
    });
  }
};

/**
 * Freeze a member's subscription (Pause validity)
 */
exports.freezeMembership = async (req, res) => {
  try {
    const { userId } = req.params;
    const { reason = 'Member requested leave' } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Member not found' });
    }

    if (user.isFrozen) {
      return res.status(400).json({ status: 'error', message: 'Membership is already paused/frozen' });
    }

    user.isFrozen = true;
    user.frozenAt = new Date();
    user.freezeReason = reason;
    user.subscriptionStatus = 'frozen';

    await user.save();
    invalidateUserCaches();

    res.status(200).json({
      status: 'success',
      message: `${user.name}'s membership has been paused.`,
      data: { user }
    });
  } catch (error) {
    console.error('Error freezing membership:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

/**
 * Unfreeze / Resume a member's subscription & auto-extend their end date
 */
exports.unfreezeMembership = async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Member not found' });
    }

    if (!user.isFrozen || !user.frozenAt) {
      return res.status(400).json({ status: 'error', message: 'Membership is not currently frozen' });
    }

    const now = new Date();
    const frozenDate = new Date(user.frozenAt);
    // Whole IST calendar days paused (freeze + resume on the same day = 0, not a free day)
    const daysFrozen = Math.max(0, istDaysBetween(frozenDate, now));

    // Shift current endDate forward by the number of frozen days
    const currentEnd = new Date(user.endDate);
    const newEnd = new Date(currentEnd.getTime() + daysFrozen * 24 * 60 * 60 * 1000);

    // Save to freeze history
    user.freezeHistory = user.freezeHistory || [];
    user.freezeHistory.push({
      frozenAt: user.frozenAt,
      resumedAt: now,
      daysFrozen,
      reason: user.freezeReason,
      originalEndDate: currentEnd,
      newEndDate: newEnd
    });

    user.isFrozen = false;
    user.frozenAt = undefined;
    user.freezeReason = undefined;
    user.endDate = newEnd;
    // Extended date may still be in the past (frozen after it had already expired)
    user.subscriptionStatus = computeSubscriptionStatus(newEnd);

    // Preserve frozen days if a renewal request is waiting for approval
    if (daysFrozen > 0 && user.pendingRenewal?.requestedPlan) {
      const shiftMs = daysFrozen * 24 * 60 * 60 * 1000;
      if (user.pendingRenewal.requestedStartDate) {
        user.pendingRenewal.requestedStartDate = new Date(new Date(user.pendingRenewal.requestedStartDate).getTime() + shiftMs);
      }
      if (user.pendingRenewal.calculatedEndDate) {
        user.pendingRenewal.calculatedEndDate = new Date(new Date(user.pendingRenewal.calculatedEndDate).getTime() + shiftMs);
      }
    }

    if (!(await saveUserGuarded(user, res))) return;
    invalidateUserCaches();
    await syncTodayAttendance(user._id, {
      status: user.subscriptionStatus,
      paymentStatus: user.paymentStatus || 'confirmed',
      plan: user.plan
    });

    res.status(200).json({
      status: 'success',
      message: daysFrozen > 0
        ? `${user.name}'s membership resumed! Validity extended by ${daysFrozen} day${daysFrozen === 1 ? '' : 's'} until ${newEnd.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}.`
        : `${user.name}'s membership resumed (paused less than a day, end date unchanged).`,
      data: {
        daysExtended: daysFrozen,
        newEndDate: newEnd,
        user
      }
    });
  } catch (error) {
    console.error('Error unfreezing membership:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
};

// Admin-side direct member registration (phone is optional)
exports.adminCreateMember = async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      gender,
      dob,
      address,
      plan,
      startDate: inputStartDate,
      paymentMethod = 'cash',
      paymentStatus = 'confirmed'
    } = req.body;

    // Validate required fields for admin registration
    if (!name || !email || !plan) {
      return res.status(400).json({
        status: 'error',
        message: 'Name, email, and plan are required'
      });
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid email format'
      });
    }

    // If phone is provided, validate format (10 digits)
    const cleanPhone = phone && phone.trim() !== '' ? phone.trim() : null;
    if (cleanPhone) {
      const phoneRegex = /^[0-9]{10}$/;
      if (!phoneRegex.test(cleanPhone)) {
        return res.status(400).json({
          status: 'error',
          message: 'Phone number must be 10 digits if provided'
        });
      }
    }

    if (!(await isPurchasablePlanAsync(plan))) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid plan selected. Unknown plans are not allowed.'
      });
    }

    const durationLabel = planDurationLabel(plan);
    const startDate = inputStartDate ? new Date(inputStartDate) : new Date();
    startDate.setHours(0, 0, 0, 0);

    const endDate = addPlanDurationToDate(startDate, plan);

    let photoPath = 'https://res.cloudinary.com/dovjfipbt/image/upload/v1744948014/default-avatar';
    if (req.file) {
      try {
        photoPath = await uploadToCloudinary(req.file.buffer, req.file.mimetype);
      } catch (uploadError) {
        console.error('Cloudinary photo upload error:', uploadError);
      }
    }

    const priceCalculation = await calculateDiscountedPrice(plan);
    const lockedAmount = priceCalculation.finalPrice;

    const userData = {
      name: name.trim(),
      email: email.toLowerCase().trim(),
      gender: gender || 'Male',
      address: address ? address.trim() : 'Gym Member',
      plan,
      originalJoinDate: startDate,
      startDate: startDate,
      endDate: endDate,
      paymentMethod: paymentMethod,
      paymentStatus: paymentStatus,
      // From the dates (a backdated plan may already be expired). Payment state lives in
      // paymentStatus, same as public registration; 'pending' here would also make the
      // member look like a self-service renewal request.
      subscriptionStatus: computeSubscriptionStatus(endDate),
      photo: photoPath
    };

    if (cleanPhone) {
      userData.phone = cleanPhone;
    }
    if (dob) {
      const parsedDob = new Date(dob);
      if (!Number.isNaN(parsedDob.getTime())) {
        userData.dob = parsedDob;
      }
    }

    const user = new User(userData);

    // Lock price in membership history
    user.membershipHistory = [{
      type: 'join',
      date: startDate,
      duration: durationLabel,
      amount: lockedAmount,
      paymentMode: paymentMethod,
      plan: plan,
      paymentStatus: paymentStatus,
      paidAt: paymentStatus === 'confirmed' ? new Date() : undefined,
      offer: priceCalculation.appliedOffer || undefined
    }];

    await user.save();
    invalidateUserCaches();
    logger.info('Member created by Admin successfully: %s (%s)', user.name, user._id);

    runInBackground('adminCreateMember notifications', async () => {
      // Send Confirmation Email with receipt if payment is confirmed, or Welcome Email if pending
      if (user.email) {
        try {
          if (paymentStatus === 'confirmed') {
            let finalReceiptUrl = '';
            try {
              const receiptUrl = await generateReceipt(user);
              if (receiptUrl && typeof receiptUrl === 'string') {
                let emailBaseUrl = getBackendUrl();
                emailBaseUrl = (emailBaseUrl || '').trim();
                if (!emailBaseUrl.startsWith('http://') && !emailBaseUrl.startsWith('https://')) {
                  emailBaseUrl = `https://${emailBaseUrl}`;
                }
                emailBaseUrl = emailBaseUrl.replace(/\/+$/, '');
                const normalizedReceiptUrl = receiptUrl.startsWith('/') ? receiptUrl : `/${receiptUrl}`;
                finalReceiptUrl = `${emailBaseUrl}${normalizedReceiptUrl}`;
              }
            } catch (rErr) {
              console.warn('Could not generate receipt URL for admin created member:', rErr.message);
            }

            const emailHtml = createPaymentConfirmationEmail(user, finalReceiptUrl);
            await sendEmail({
              email: user.email,
              subject: '⭐ Payment Confirmed - {{GYM_NAME}} Official Receipt & Tax Invoice',
              html: emailHtml
            });
            console.log('✅ Admin-created member payment confirmation email sent to:', user.email);
          } else {
            await sendEmail({
              email: user.email,
              subject: 'Welcome to {{GYM_NAME}} - Registration Received',
              html: createRegistrationEmail(user)
            });
            console.log('✅ Admin-created member registration email sent to:', user.email);
          }
        } catch (emailError) {
          console.error('Error sending confirmation email for admin-created member:', emailError);
        }
      }

      // Send WhatsApp if phone exists
      if (user.phone) {
        try {
          const text = `Hi ${user.name}, welcome to {{GYM_NAME}}! Your plan ${user.plan} starts on ${new Date(user.startDate).toLocaleDateString('en-GB')} and ends on ${new Date(user.endDate).toLocaleDateString('en-GB')}.`;
          await sendWhatsAppText({ phone: user.phone, message: text });
        } catch (waError) {
          console.error('WhatsApp welcome message error:', waError);
        }
      }
    });

    res.status(201).json({
      status: 'success',
      message: 'Member registered successfully by Admin',
      data: { user }
    });
  } catch (error) {
    console.error('Admin create member error:', error);
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0] || 'Email or Phone';
      return res.status(400).json({
        status: 'error',
        message: `${field} already exists in database`,
        field
      });
    }
    res.status(500).json({
      status: 'error',
      message: error.message || 'Error creating member'
    });
  }
};
// PATCH /api/users/:id/trainer { trainerId: string | null } — owner / receptionist
exports.assignTrainer = async (req, res) => {
  try {
    const Admin = require('../models/Admin');
    const { trainerId } = req.body || {};
    let value = null;
    if (trainerId) {
      const t = await Admin.findOne({ _id: trainerId, role: 'trainer', isActive: { $ne: false } }).select('_id').lean();
      if (!t) return res.status(400).json({ status: 'error', message: 'Trainer not found' });
      value = t._id;
    }
    const user = await User.findByIdAndUpdate(req.params.id, { assignedTrainer: value }, { new: true }).select('_id assignedTrainer');
    if (!user) return res.status(404).json({ status: 'error', message: 'Member not found' });
    invalidateUserCaches();
    res.json({ status: 'success', data: { assignedTrainer: user.assignedTrainer } });
  } catch (e) {
    res.status(400).json({ status: 'error', message: 'Could not assign trainer' });
  }
};
