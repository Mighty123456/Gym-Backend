const express = require('express');
const router = express.Router();
const plan = require('../controllers/planController');
const { protect } = require('../middleware/auth');
const { docUpload } = require('../middleware/docUpload');
const { handleUploadError } = require('../middleware/upload');

// Admin only: diet / workout templates and member plan assignment
router.use(protect);

// Upload a PDF / TXT / Word / image file for a plan (max 4 MB)
router.post('/upload', docUpload.single('file'), handleUploadError, plan.uploadAttachment);

router.route('/templates')
  .get(plan.listTemplates)
  .post(plan.createTemplate);
router.route('/templates/:id')
  .put(plan.updateTemplate)
  .delete(plan.deleteTemplate);

router.get('/member/:userId', plan.getMemberPlans);
router.post('/member/:userId', plan.assignPlan);
router.delete('/:planId', plan.removePlan);
router.get('/:planId/pdf', plan.adminPlanPdf);

module.exports = router;
