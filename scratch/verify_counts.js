const mongoose = require('mongoose');
const User = require('../models/User');
const StoreSale = require('../models/StoreSale');
require('dotenv').config();

const verifyCount = async () => {
  try {
    console.log('Connecting to database...');
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected.');

    const today = new Date();
    
    // Total users (excluding deleted)
    const totalUsers = await User.countDocuments({ isDeleted: { $ne: true } });
    
    // Active members (Confirmed + Not Expired)
    const activeMembers = await User.countDocuments({
      isDeleted: { $ne: true },
      paymentStatus: 'confirmed',
      endDate: { $gt: today }
    });

    // Inactive/Expired but Confirmed
    const expiredConfirmed = await User.countDocuments({
      isDeleted: { $ne: true },
      paymentStatus: 'confirmed',
      endDate: { $lte: today }
    });

    // Pending Members
    const pendingMembers = await User.countDocuments({
      isDeleted: { $ne: true },
      paymentStatus: 'pending'
    });

    // Calculate Total Membership Revenue (sum of all confirmed entries across all users)
    const allUsers = await User.find({}).select('membershipHistory').lean();
    let totalMembershipRevenue = 0;
    allUsers.forEach(u => {
      if (u.membershipHistory) {
        u.membershipHistory.forEach(entry => {
          if (entry.paymentStatus === 'confirmed') {
            totalMembershipRevenue += (entry.amount || 0);
          }
        });
      }
    });

    // Store Revenue (paidAmount from confirmed/completed sales)
    const storeSales = await StoreSale.find({
        orderStatus: { $in: ['confirmed', 'completed'] },
        paymentStatus: { $ne: 'unpaid' }
    }).select('paidAmount').lean();
    const totalStoreRevenue = storeSales.reduce((sum, s) => sum + (s.paidAmount || 0), 0);

    // Pending Store Sales
    const pendingStoreSales = await StoreSale.countDocuments({
        orderStatus: 'pending'
    });

    console.log('\n--- Accuracy Check ---');
    console.log(`Total Users (excl. deleted): ${totalUsers}`);
    console.log(`Active Members (Confirmed & Not Expired): ${activeMembers}`);
    console.log(`Expired but previously Confirmed: ${expiredConfirmed}`);
    console.log(`Pending Members (Awaiting approval): ${pendingMembers}`);
    
    console.log(`\n--- Financial Verification (All-Time) ---`);
    console.log(`Membership Revenue: ₹${totalMembershipRevenue.toLocaleString()}`);
    console.log(`Store Revenue:      ₹${totalStoreRevenue.toLocaleString()}`);
    console.log(`Combined Total:     ₹${(totalMembershipRevenue + totalStoreRevenue).toLocaleString()}`);
    
    console.log(`\n--- Tasks to do ---`);
    console.log(`Pending Membership:  ${pendingMembers}`);
    console.log(`Pending Store Sales: ${pendingStoreSales}`);
    console.log(`Total Tasks:         ${pendingMembers + pendingStoreSales}`);

    console.log('\nToday is:', today.toISOString());
    console.log('----------------------\n');

    process.exit(0);
  } catch (error) {
    console.error('Error:', error);
    process.exit(1);
  }
};

verifyCount();
