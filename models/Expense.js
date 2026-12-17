const mongoose = require('mongoose');

const ExpenseSchema = new mongoose.Schema({
    title: {
        type: String,
        required: [true, 'Please provide an expense title'],
        trim: true
    },
    amount: {
        type: Number,
        required: [true, 'Please provide an amount']
    },
    category: {
        type: String,
        enum: ['Rent', 'Utilities', 'Salaries', 'Maintenance', 'Equipment', 'Marketing', 'Other'],
        default: 'Other',
        required: true
    },
    date: {
        type: Date,
        default: Date.now,
        required: true
    },
    paymentMethod: {
        type: String,
        enum: ['Cash', 'Online'],
        default: 'Cash'
    },
    description: {
        type: String,
        trim: true
    }
}, { timestamps: true });

// Add Indexes for performance and scalability
ExpenseSchema.index({ date: -1 });
ExpenseSchema.index({ category: 1 });

module.exports = mongoose.model('Expense', ExpenseSchema);
