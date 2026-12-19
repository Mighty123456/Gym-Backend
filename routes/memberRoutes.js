const express = require('express');
const router = express.Router();
const memberAuthController = require('../controllers/memberAuthController');
const webauthnController = require('../controllers/webauthnController');
const planController = require('../controllers/planController');
const userController = require('../controllers/userController');
const { protectMember } = require('../middleware/auth');
const { checkInLimiter, aiCoachLimiter } = require('../middleware/rateLimiter');
const { upload, handleUploadError } = require('../middleware/upload');

// Public Member Login
router.post('/login', checkInLimiter, memberAuthController.memberLogin);

// Protected Member Routes (Session Token required)
router.get('/profile', protectMember, memberAuthController.getMemberProfile);
router.patch('/profile', protectMember, upload.single('photo'), handleUploadError, memberAuthController.updateMemberProfile);
router.get('/attendance-calendar', protectMember, memberAuthController.getMemberMonthlyAttendance);
router.get('/my-qr', protectMember, memberAuthController.getMemberPersonalQR);
router.post('/scan-checkin', protectMember, memberAuthController.memberScanCheckIn);

// Mobile Fingerprint (WebAuthn / Passkey) Check-In + Optional GPS Geofence
router.get('/passkey/status', protectMember, webauthnController.getPasskeyStatus);
router.post('/passkey/register/options', protectMember, webauthnController.getRegisterOptions);
router.post('/passkey/register/verify', protectMember, webauthnController.verifyRegister);
router.post('/passkey/checkin/options', protectMember, checkInLimiter, webauthnController.getCheckInOptions);
router.post('/passkey/checkin/verify', protectMember, checkInLimiter, webauthnController.verifyCheckIn);

// In-app renewal (same approval flow as the emailed renewal link)
router.get('/renewal-options', protectMember, userController.memberRenewalOptions);
router.post('/renew', protectMember, checkInLimiter, userController.memberRenewMembership);

// Diet / workout plans assigned by the gym (still readable when membership has expired)
router.get('/plans', protectMember, planController.getMyPlans);
router.get('/plans/:type/pdf', protectMember, planController.myPlanPdf);

// Body measurements & fitness progress log
router.get('/measurements', protectMember, memberAuthController.getMeasurements);
router.post('/measurements', protectMember, upload.single('photo'), handleUploadError, memberAuthController.addMeasurement);
router.delete('/measurements/:id', protectMember, memberAuthController.deleteMeasurement);

// Member store credit & order history
router.get('/store-orders', protectMember, memberAuthController.getMemberStoreOrders);

// AI Body, Attendance & Habit Coach (Gemini + deterministic offline fallback)
router.post('/ai-coach', protectMember, aiCoachLimiter, memberAuthController.getMemberAiCoach);

// AI Ghar-Ka-Khana / Hinglish Meal & Protein Scanner
router.post('/meal-scan', protectMember, aiCoachLimiter, upload.single('photo'), handleUploadError, memberAuthController.analyzeMemberMeal);

module.exports = router;

