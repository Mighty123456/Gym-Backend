const User = require('../models/User');
const { sendEmail } = require('./emailService');
const { sendWhatsAppText } = require('./whatsappService');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { istStartOfToday, istMonthRange, istYearRange } = require('../utils/formatters');

// Revenue belongs to the month the money was collected (paidAt), falling back to the
// entry date for old records without paidAt — same rule as the admin revenue screens.
const revenueStages = (start, end) => [
  {
    $match: {
      'membershipHistory.paymentStatus': 'confirmed',
      $or: [
        { 'membershipHistory.paidAt': { $gte: start, $lte: end } },
        { 'membershipHistory.date': { $gte: start, $lte: end } }
      ]
    }
  },
  { $unwind: '$membershipHistory' },
  { $addFields: { _revDate: { $ifNull: ['$membershipHistory.paidAt', '$membershipHistory.date'] } } },
  { $match: { 'membershipHistory.paymentStatus': 'confirmed', _revDate: { $gte: start, $lte: end } } }
];

const checkExpiredSubscriptions = async () => {
  try {
    // Determine current date in Indian Standard Time (IST)
    // 00:00 IST today as an absolute instant (Date.UTC(y,m,d) was 05:30 IST)
    const today = istStartOfToday();

    // Find users whose subscriptions have expired (excluding currently frozen / paused members)
    const expiredUsers = await User.find({
      endDate: { $lt: today },
      subscriptionStatus: { $nin: ['expired', 'frozen'] },
      isFrozen: { $ne: true }
    });

    // Update their status and send notifications
    for (const user of expiredUsers) {
      try {
        user.subscriptionStatus = 'expired';
        // Generate secure renewal token with nonce and distinct secret
        const renewalNonce = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
        user.renewalTokenNonce = renewalNonce;
        await user.save();

        const renewalSecret = process.env.RENEWAL_JWT_SECRET || (process.env.JWT_SECRET + '_renewal');
        const renewalToken = jwt.sign(
          { userId: user._id.toString(), nonce: renewalNonce, typ: 'member_renewal' },
          renewalSecret,
          { expiresIn: '7d' }
        );

        const { getFrontendUrl } = require('../config/urls');
        const frontendUrl = process.env.FRONTEND_URL || getFrontendUrl();
        const renewalUrl = `${frontendUrl}/renew-membership/${renewalToken}`;

        const { escapeHtml } = require('./emailService');
        const safeName = escapeHtml(user.name);

        // Send notification email with individual error handling
        try {
          await sendEmail({
            email: user.email,
            subject: '{{GYM_NAME}} Membership Expired',
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h1>Your {{GYM_NAME}} Membership Has Expired</h1>
                <p>Dear ${safeName},</p>
                <p>Your membership plan has expired on ${new Date(user.endDate).toLocaleDateString('en-GB')}.</p>
                <p>To continue enjoying our services, please renew your membership.</p>
                <div style="text-align:center; margin: 30px 0;">
                  <a href="${renewalUrl}" style="background-color: #4F46E5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">
                    Renew Membership
                  </a>
                </div>
                <p>Thank you for choosing {{GYM_NAME}}!</p>
              </div>
            `
          });
        } catch (emailErr) {
          console.error(`Failed to send expired email to ${user.email} (continuing run):`, emailErr.message);
        }

        try {
          const text = `Hi ${user.name}, your {{GYM_NAME}} membership expired on ${new Date(user.endDate).toLocaleDateString('en-GB')}. Renew here: ${renewalUrl}`;
          await sendWhatsAppText({ phone: user.phone, message: text });
        } catch (waError) {
          console.error('WhatsApp expired notify error:', waError.message);
        }
      } catch (userErr) {
        console.error(`Error processing expired user ${user._id}:`, userErr.message);
      }
    }

    // Find users whose subscriptions are expiring soon (e.g., at daysLeft === 7 or daysLeft === 1)
    // to prevent spamming members with 7 consecutive duplicate emails every single day
    const sevenDaysFromNow = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
    const nearingExpiry = await User.find({
      endDate: {
        $gt: today,
        $lte: sevenDaysFromNow
      },
      subscriptionStatus: 'active',
      isFrozen: { $ne: true }
    });

    // Send reminder emails at milestone intervals (7 days, 3 days, 1 day)
    for (const user of nearingExpiry) {
      try {
        const daysLeft = Math.ceil((new Date(user.endDate).getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
        // Only notify on key milestones: 7, 3, or 1 day left
        if (daysLeft !== 7 && daysLeft !== 3 && daysLeft !== 1) {
          continue;
        }

        const { escapeHtml } = require('./emailService');
        const safeName = escapeHtml(user.name);

        try {
          await sendEmail({
            email: user.email,
            subject: `{{GYM_NAME}} Membership Expiring in ${daysLeft} Day${daysLeft > 1 ? 's' : ''}`,
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h1>Your {{GYM_NAME}} Membership is Expiring Soon</h1>
                <p>Dear ${safeName},</p>
                <p>Your membership plan will expire in ${daysLeft} days on ${new Date(user.endDate).toLocaleDateString('en-GB')}.</p>
                <p>To avoid any interruption in services, please renew your membership before it expires.</p>
                <p>Thank you for choosing {{GYM_NAME}}!</p>
              </div>
            `
          });
        } catch (emailErr) {
          console.error(`Failed to send expiring reminder email to ${user.email} (continuing run):`, emailErr.message);
        }

        try {
          const text = `Hi ${user.name}, your {{GYM_NAME}} membership expires in ${daysLeft} days on ${new Date(user.endDate).toLocaleDateString('en-GB')}.`;
          await sendWhatsAppText({ phone: user.phone, message: text });
        } catch (waError) {
          console.error('WhatsApp expiry soon error:', waError.message);
        }
      } catch (remindErr) {
        console.error(`Error sending reminder to ${user._id}:`, remindErr.message);
      }
    }
  } catch (error) {
    console.error('Error checking subscriptions:', error);
  }
};

const calculateMonthlyRevenue = async (year, month) => {
  try {
    // Create start and end dates for the specified month
    // IST month (month is 1-based here)
    const { start: startDate, end: endDate } = istMonthRange(year, month - 1);

    const result = await User.aggregate([
      // All users incl. deleted (revenue is preserved for accounting)
      ...revenueStages(startDate, endDate),
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: '$membershipHistory.amount' },
          cashRevenue: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.paymentMode', 'cash'] },
                '$membershipHistory.amount',
                0
              ]
            }
          },
          onlineRevenue: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.paymentMode', 'online'] },
                '$membershipHistory.amount',
                0
              ]
            }
          },
          newSubscriptions: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.type', 'join'] },
                1,
                0
              ]
            }
          },
          renewals: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.type', 'renewal'] },
                1,
                0
              ]
            }
          }
        }
      }
    ]);

    return {
      month,
      year,
      totalRevenue: result[0]?.totalRevenue || 0,
      cashRevenue: result[0]?.cashRevenue || 0,
      onlineRevenue: result[0]?.onlineRevenue || 0,
      newSubscriptionsCount: result[0]?.newSubscriptions || 0,
      renewalsCount: result[0]?.renewals || 0,
      startDate,
      endDate
    };
  } catch (error) {
    console.error('Error calculating monthly revenue:', error);
    throw error;
  }
};

const calculateYearlyRevenue = async (year) => {
  try {
    const { start: startDate, end: endDate } = istYearRange(year);

    const result = await User.aggregate([
      // All users incl. deleted (revenue is preserved for accounting)
      ...revenueStages(startDate, endDate),
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: '$membershipHistory.amount' },
          cashRevenue: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.paymentMode', 'cash'] },
                '$membershipHistory.amount',
                0
              ]
            }
          },
          onlineRevenue: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.paymentMode', 'online'] },
                '$membershipHistory.amount',
                0
              ]
            }
          },
          newSubscriptions: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.type', 'join'] },
                1,
                0
              ]
            }
          },
          renewals: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.type', 'renewal'] },
                1,
                0
              ]
            }
          }
        }
      }
    ]);

    return {
      year,
      totalRevenue: result[0]?.totalRevenue || 0,
      cashRevenue: result[0]?.cashRevenue || 0,
      onlineRevenue: result[0]?.onlineRevenue || 0,
      newSubscriptionsCount: result[0]?.newSubscriptions || 0,
      renewalsCount: result[0]?.renewals || 0,
      startDate,
      endDate
    };
  } catch (error) {
    console.error('Error calculating yearly revenue:', error);
    throw error;
  }
};

const calculateRevenueByPlan = async () => {
  try {
    const result = await User.aggregate([
      {
        $unwind: '$membershipHistory'
      },
      {
        $match: {
          // Include all users (including deleted ones) for revenue calculations
          // Revenue data must be preserved even after member deletion for accounting purposes
          'membershipHistory.paymentStatus': 'confirmed'
        }
      },
      {
        $group: {
          _id: '$membershipHistory.plan',
          totalRevenue: { $sum: '$membershipHistory.amount' },
          count: { $sum: 1 },
          cashRevenue: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.paymentMode', 'cash'] },
                '$membershipHistory.amount',
                0
              ]
            }
          },
          onlineRevenue: {
            $sum: {
              $cond: [
                { $eq: ['$membershipHistory.paymentMode', 'online'] },
                '$membershipHistory.amount',
                0
              ]
            }
          }
        }
      }
    ]);

    const planRevenue = {};
    result.forEach(item => {
      planRevenue[item._id] = {
        totalRevenue: item.totalRevenue,
        count: item.count,
        cashRevenue: item.cashRevenue,
        onlineRevenue: item.onlineRevenue
      };
    });

    return planRevenue;
  } catch (error) {
    console.error('Error calculating revenue by plan:', error);
    throw error;
  }
};

const getRevenueForDateRange = async (startDate, endDate) => {
  try {
    // Ensure dates are in UTC
    // Walk IST calendar months from start to end
    const IST = 5.5 * 60 * 60 * 1000;
    const s0 = new Date(new Date(startDate).getTime() + IST);
    const e0 = new Date(new Date(endDate).getTime() + IST);
    let y = s0.getUTCFullYear(), m = s0.getUTCMonth();
    const endY = e0.getUTCFullYear(), endM = e0.getUTCMonth();
    const start = istMonthRange(y, m).start;
    const end = istMonthRange(endY, endM).end;

    const monthlyRevenues = [];
    while (y < endY || (y === endY && m <= endM)) {
      monthlyRevenues.push(await calculateMonthlyRevenue(y, m + 1));
      m += 1;
      if (m > 11) { m = 0; y += 1; }
    }

    // Calculate totals for the date range
    const totals = monthlyRevenues.reduce((acc, curr) => ({
      totalRevenue: acc.totalRevenue + curr.totalRevenue,
      cashRevenue: acc.cashRevenue + curr.cashRevenue,
      onlineRevenue: acc.onlineRevenue + curr.onlineRevenue,
      newSubscriptionsCount: acc.newSubscriptionsCount + curr.newSubscriptionsCount,
      renewalsCount: acc.renewalsCount + curr.renewalsCount
    }), {
      totalRevenue: 0,
      cashRevenue: 0,
      onlineRevenue: 0,
      newSubscriptionsCount: 0,
      renewalsCount: 0
    });

    return {
      monthlyRevenues,
      totals,
      startDate: start,
      endDate: end
    };
  } catch (error) {
    console.error('Error getting revenue for date range:', error);
    throw error;
  }
};

module.exports = {
  checkExpiredSubscriptions,
  calculateMonthlyRevenue,
  getRevenueForDateRange
}; 