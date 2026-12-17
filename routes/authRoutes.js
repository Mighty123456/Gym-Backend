const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { protect } = require('../middleware/auth');
const { authLimiter, strictAuthLimiter } = require('../middleware/rateLimiter');

router.post('/login', authLimiter, authController.login);
router.post('/logout', protect, authController.logout);
router.get('/verify', protect, authController.verifyToken);
router.get('/me', protect, authController.me);
router.post('/forgot-password', strictAuthLimiter, authController.forgotPassword);
router.post('/verify-otp', strictAuthLimiter, authController.verifyOTP);
router.post('/reset-password/:token', strictAuthLimiter, authController.resetPassword);

module.exports = router; 