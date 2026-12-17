const express = require('express');
const router = express.Router();
const receiptController = require('../controllers/receiptController');
const { protect, requireAccess } = require('../middleware/auth');

// Run admin auth only when a Bearer token is sent; otherwise fall through so the
// controller can accept a signed receipt token (?token=) from emailed links.
const optionalAdmin = (req, res, next) =>
  (req.headers.authorization || '').startsWith('Bearer ') ? protect(req, res, next) : next();

router.get('/health', receiptController.checkHealth);
router.get('/download/:userId', optionalAdmin, receiptController.downloadReceipt);
router.get('/preview/:userId', optionalAdmin, receiptController.previewReceipt);
router.get('/verify', protect, receiptController.verifyReceipt);
router.get('/verify/:receiptNumber', receiptController.verifyReceiptHtml);

// Note: The members/download-pdf endpoint conceptually belongs here or in membersRoutes.
// For now, it stays closely associated with receipts.
router.get('/members/download-pdf', protect, requireAccess({ action: 'exportMembersPdf' }), receiptController.downloadAllMembersPdf);

module.exports = router;
