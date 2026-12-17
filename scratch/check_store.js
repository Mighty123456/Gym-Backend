const mongoose = require('mongoose');
const StoreSale = require('../models/StoreSale');
require('dotenv').config();

const checkStore = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    const count = await StoreSale.countDocuments();
    console.log('Total Store Sales:', count);
    if (count > 0) {
        const samples = await StoreSale.find().limit(5).lean();
        samples.forEach(s => {
            console.log(`Sale ID: ${s._id}, Status: ${s.orderStatus}, Payment: ${s.paymentStatus}, Paid: ${s.paidAmount}`);
        });
    }
    process.exit(0);
};
checkStore();
