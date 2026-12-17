const express = require('express');
const router = express.Router();
const {
    submitContactForm,
    getInquiries,
    updateInquiryStatus,
    deleteInquiry,
    getInquirySummary,
    createLead
} = require('../controllers/contactController');
const { protect, requireAccess } = require('../middleware/auth');

const { contactFormLimiter } = require('../middleware/rateLimiter');

// Public route to submit contact form (rate-limited by IP to prevent spam relay)
router.post('/', contactFormLimiter, submitContactForm);

// Protected routes (Admin only)
router.use(protect);
router.get('/', getInquiries);
router.get('/summary', getInquirySummary);
router.post('/leads', createLead);
router.put('/:id', updateInquiryStatus);
router.delete('/:id', requireAccess({ action: 'deleteInquiries' }), deleteInquiry);

module.exports = router;
