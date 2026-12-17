const Expense = require('../models/Expense');
const logger = require('../utils/logger');
const { istMonthRange, istYearRange } = require('../utils/formatters');

// @desc    Add a new expense
// @route   POST /api/expenses
// @access  Private
exports.addExpense = async (req, res) => {
    try {
        const { title, amount, category, date, paymentMethod, description } = req.body;

        const expense = await Expense.create({
            title,
            amount,
            category,
            date,
            paymentMethod,
            description
        });

        res.status(201).json({
            status: 'success',
            data: {
                expense
            }
        });
    } catch (error) {
        res.status(400).json({
            status: 'fail',
            message: error.message
        });
    }
};

// @desc    Get all expenses (can filter by month and year)
// @route   GET /api/expenses
// @access  Private
exports.getExpenses = async (req, res) => {
    try {
        const { month, year } = req.query;
        let query = {};

        // IST calendar boundaries (the server runs in UTC; the gym's month starts at
        // 00:00 IST) through the last millisecond (.999) of the period.
        // month is 0-indexed (0 = Jan, 11 = Dec).
        const y = parseInt(year, 10);
        const m = parseInt(month, 10);
        if (month !== undefined && year && Number.isInteger(y) && Number.isInteger(m) && m >= 0 && m <= 11) {
            const { start, end } = istMonthRange(y, m);
            query.date = { $gte: start, $lte: end };
        } else if (year && Number.isInteger(y)) {
            const { start, end } = istYearRange(y);
            query.date = { $gte: start, $lte: end };
        }

        // Read-only list → plain objects (no Mongoose document hydration)
    const expenses = await Expense.find(query).sort({ date: -1 }).lean();

        res.status(200).json({
            status: 'success',
            results: expenses.length,
            data: {
                expenses
            }
        });
    } catch (error) {
        res.status(400).json({
            status: 'fail',
            message: error.message
        });
    }
};

// @desc    Delete an expense
// @route   DELETE /api/expenses/:id
// @access  Private
exports.deleteExpense = async (req, res) => {
    try {
        await Expense.findByIdAndDelete(req.params.id);

        res.status(200).json({
            status: 'success',
            data: null
        });
    } catch (error) {
        res.status(400).json({
            status: 'fail',
            message: error.message
        });
    }
};
