const express = require('express');
const router = express.Router();
const { protect, ownerOnly } = require('../middleware/auth');
const { backfillMembershipHistory, getMigrationStatus, backfillPaidAt, getDataHealth, repairDataHealth } = require('../controllers/migrationController');

// All migration routes require admin auth
router.use(protect, ownerOnly);

// GET  /api/migrate/status   — preview how many members need backfilling
router.get('/status', getMigrationStatus);

// POST /api/migrate/backfill-membership-history — run the migration
router.post('/backfill-membership-history', backfillMembershipHistory);

// POST /api/migrate/backfill-paid-at[?apply=true] — dry run by default
router.post('/backfill-paid-at', backfillPaidAt);

// GET  /api/migrate/data-health        — list bad durations / members whose summary disagrees with history
// POST /api/migrate/data-health/repair — apply the certain fixes
router.get('/data-health', getDataHealth);
router.post('/data-health/repair', repairDataHealth);

module.exports = router;
