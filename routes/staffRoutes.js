const express = require('express');
const router = express.Router();
const staff = require('../controllers/staffController');
const { protect, ownerOnly } = require('../middleware/auth');

// Staff accounts: owner only
// Trainer picker: any non-trainer staff (trainers are blocked by protect's allow-list).
router.get('/trainers', protect, staff.listTrainers);
router.post('/punch', protect, staff.punchStaffAttendance);
router.get('/attendance', protect, staff.getStaffAttendanceSummary);
router.use(protect, ownerOnly);
router.route('/permissions').get(staff.getPermissions).put(staff.updatePermissions);
router.post('/payroll-sync', staff.syncPayrollExpense);
router.route('/').get(staff.listStaff).post(staff.createStaff);
router.route('/:id').patch(staff.updateStaff).delete(staff.deleteStaff);

module.exports = router;
