const express = require('express');
const router = express.Router();
const {
    getDRSDuties,
    createDRSDuty,
    updateDRSDuty,
    deleteDRSDuty,
    getDRSDutiesByVehicle,
    collectDRSPayment,
    getDRSDutyPayments,
    updateDutySlipExtraKm
} = require('../controllers/drsController');
const {
    syncFromSheetWebhook,
    getSheetData
} = require('../controllers/drsSyncController');
const { adminOrExecutive, checkCompany, protect } = require('../middleware/authMiddleware');

// Public Webhook endpoint for Google Apps Script
router.post('/sync/sheet-webhook', syncFromSheetWebhook);
router.get('/sync/sheet-data/:companyId', getSheetData);

router.use(protect);

router.route('/')
    .post(adminOrExecutive, createDRSDuty);

router.route('/duty/:id/payments')
    .get(adminOrExecutive, getDRSDutyPayments);

router.route('/:companyId/by-vehicle')
    .get(adminOrExecutive, checkCompany, getDRSDutiesByVehicle);

router.route(['/:companyId', '/company/:companyId'])
    .get(adminOrExecutive, checkCompany, getDRSDuties);

router.route('/:id/collect-payment')
    .post(adminOrExecutive, collectDRSPayment);

router.route('/:id/duty-slip-extra-km')
    .put(adminOrExecutive, updateDutySlipExtraKm);

router.route('/:id')
    .put(adminOrExecutive, updateDRSDuty)
    .delete(adminOrExecutive, deleteDRSDuty);

module.exports = router;
