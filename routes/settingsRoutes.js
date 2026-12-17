const express = require('express');
const router = express.Router();
const settingsController = require('../controllers/settingsController');
const { protect, requireAccess } = require('../middleware/auth');

// Public routes
router.get('/pricing', settingsController.getPlanPricing);
router.get('/gym-info', settingsController.getGymInfo);
router.get('/offers', settingsController.getOffers);
router.get('/manifest/:app', settingsController.getPwaManifest);

// Protected routes
router.get('/', protect, settingsController.getSettings);
router.put('/', protect, requireAccess({ section: 'settings' }), settingsController.updateSettings);
router.patch('/', protect, requireAccess({ section: 'settings' }), settingsController.updateSettings);

module.exports = router;
