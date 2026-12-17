const express = require('express');
const router = express.Router();
const expenseController = require('../controllers/expenseController');
const { protect, requireAccess } = require('../middleware/auth');

router.use(protect, requireAccess({ section: 'expenses' }));

router.route('/')
    .get(expenseController.getExpenses)
    .post(expenseController.addExpense);

router.route('/:id')
    .delete(expenseController.deleteExpense);

module.exports = router;
