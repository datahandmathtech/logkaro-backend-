const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const { protect, adminOrExecutive, checkCompany } = require('../middleware/authMiddleware');
const {
    getWorkspace,
    createVendor,
    updateVendor,
    createSharedEvent,
    toggleSharedEvent,
    createDuty,
    updateDuty,
    updateDutyRevenue,
    deleteDuty,
    createFinalBill,
    toggleBillHold,
    replaceBillAttachment,
    createPaymentVoucher,
    updatePaymentVoucher,
    deletePaymentVoucher,
    createAllocation
} = require('../controllers/outsideFleetController');

const billUploadDir = path.resolve(__dirname, '../../uploads/vendor-bills');
if (!fs.existsSync(billUploadDir)) {
    fs.mkdirSync(billUploadDir, { recursive: true });
}

const billStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, billUploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        const safeExt = ['.pdf', '.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.bin';
        cb(null, `vbill-${Date.now()}-${Math.round(Math.random() * 1e9)}${safeExt}`);
    }
});

const billUpload = multer({
    storage: billStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
        if (allowed.includes(file.mimetype)) return cb(null, true);
        cb(new Error('Choose a PDF, PNG, JPEG or WebP invoice.'));
    }
});

router.use(protect);

router.get('/workspace/:companyId', adminOrExecutive, checkCompany, getWorkspace);

router.post('/vendors', adminOrExecutive, checkCompany, createVendor);
router.put('/vendors/:id', adminOrExecutive, checkCompany, updateVendor);

router.post('/events', adminOrExecutive, checkCompany, createSharedEvent);
router.patch('/events/:id/toggle', adminOrExecutive, checkCompany, toggleSharedEvent);

router.post('/duties', adminOrExecutive, checkCompany, createDuty);
router.put('/duties/:id', adminOrExecutive, checkCompany, updateDuty);
router.patch('/duties/:id/revenue', adminOrExecutive, checkCompany, updateDutyRevenue);
router.delete('/duties/:id', adminOrExecutive, checkCompany, deleteDuty);

router.post('/bills', adminOrExecutive, billUpload.single('attachment'), checkCompany, createFinalBill);
router.patch('/bills/:id/hold', adminOrExecutive, checkCompany, toggleBillHold);
router.patch('/bills/:id/attachment', adminOrExecutive, billUpload.single('file'), checkCompany, replaceBillAttachment);

router.post('/payments', adminOrExecutive, checkCompany, createPaymentVoucher);
router.put('/payments/:id', adminOrExecutive, checkCompany, updatePaymentVoucher);
router.delete('/payments/:id', adminOrExecutive, checkCompany, deletePaymentVoucher);

router.post('/allocations', adminOrExecutive, checkCompany, createAllocation);

module.exports = router;
