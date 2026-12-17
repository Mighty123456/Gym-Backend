const express = require('express');
const router = express.Router();
const pt = require('../controllers/ptController');
const { protect, ownerOnly, requireAccess } = require('../middleware/auth');

router.use(protect);

router.get('/', pt.listPackages);
router.post('/', pt.createPackage);
router.post('/:id/punch', pt.punchSession);
router.get('/commissions', requireAccess({ sections: ['revenue', 'reports'], action: 'viewRevenue' }), pt.getCommissionSummary);
router.delete('/:id', ownerOnly, pt.deletePackage);

module.exports = router;
