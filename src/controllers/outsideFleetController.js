const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

const OutsideVendor = require('../models/OutsideVendor');
const Vehicle = require('../models/Vehicle');
const VendorPayment = require('../models/VendorPayment');
const VendorBill = require('../models/VendorBill');
const VendorBillAllocation = require('../models/VendorBillAllocation');
const OutsideEventCategory = require('../models/OutsideEventCategory');
const OutsideAuditLog = require('../models/OutsideAuditLog');
const {
    recordFinancialTransaction,
    updateFinancialTransaction,
    removeFinancialTransaction
} = require('../services/transactionSyncService');
const { syncFromVehicleUpdate, syncFromVehicleDelete } = require('../utils/outsideCarSync');
const {
    cents,
    rupees,
    normNameKey,
    normSymbol,
    normPlate,
    toISTDateStr,
    getDutyDateStr,
    resolveDutySide,
    resolveDutyAmountPaise,
    validateAndNormalizeRateCard,
    ensureVendorByName,
    clearOutsideWorkspaceCache,
    getNextPaymentVoucherNumber,
    loadNormalizedWorkspace,
    getInvoiceRemainingPaise,
    getVoucherFreePaise
} = require('../utils/outsideFleetLedger');

const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const normalizePaymentMode = (method) => {
    const raw = String(method || '').trim();
    if (!raw) return 'Bank Transfer';
    if (raw.toLowerCase() === 'bank transfer') return 'Bank Transfer';
    if (['Cash', 'UPI', 'Cheque', 'Other', 'Others'].includes(raw)) return raw;
    return 'Bank Transfer';
};

const safeAudit = async (companyId, action, entityType, entityId, userId, before = null, after = null) => {
    clearOutsideWorkspaceCache(companyId);
    try {
        await OutsideAuditLog.create({
            company: companyId,
            action,
            entityType,
            entityId,
            before,
            after,
            user: userId || undefined
        });
    } catch (err) {
        console.error('[OutsideFleetAudit] Error:', err.message);
    }
};

// @desc    Get complete normalized Outside Fleet workspace dataset
// @route   GET /api/outside-fleet/workspace/:companyId
// @access  Private/Admin/Executive
const getWorkspace = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.params.companyId;
    if (!companyId) {
        res.status(400);
        throw new Error('Company ID is required');
    }
    const workspace = await loadNormalizedWorkspace(companyId);
    res.json({ success: true, ...workspace });
});

// @desc    Register a new Outside Vendor
// @route   POST /api/outside-fleet/vendors
// @access  Private/Admin/Executive
const createVendor = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.body.companyId;
    const {
        name,
        mobile = '',
        contact = '',
        city = '',
        address = '',
        gstin = '',
        openingAmount = 0,
        openingSide = 'cr',
        openingDate = '',
        card
    } = req.body;

    if (!companyId) {
        res.status(400);
        throw new Error('Company ID is required');
    }
    const cleanName = String(name || '').trim();
    if (!cleanName) {
        res.status(400);
        throw new Error('Enter the vendor name.');
    }

    const cleanMobile = String(mobile || '').trim();
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const normalizedCard = validateAndNormalizeRateCard(card);

    const openCents = cents(openingAmount || 0);
    if (!Number.isFinite(openCents) || openCents < 0 || !['cr', 'dr'].includes(openingSide)) {
        res.status(400);
        throw new Error('Enter a valid opening balance and balance type.');
    }
    const finalOpenDate = openingDate && VALID_DATE_RE.test(openingDate) ? openingDate : toISTDateStr(new Date());

    const existingVendors = await OutsideVendor.find({ company: companyId }).lean();
    const duplicate = existingVendors.find(
        (v) =>
            normSymbol(v.name) === normSymbol(cleanName) ||
            (cleanMobile && v.mobile === cleanMobile) ||
            (cleanGstin && v.gstin === cleanGstin)
    );
    if (duplicate) {
        res.status(400);
        throw new Error('A vendor already exists with this name, mobile or GSTIN.');
    }

    const regCount = existingVendors.filter((v) => v.type !== 'casual').length;
    const vendor = await OutsideVendor.create({
        company: companyId,
        code: `V-${String(regCount + 1).padStart(3, '0')}`,
        name: cleanName,
        normalizedName: normNameKey(cleanName),
        type: 'regular',
        mobile: cleanMobile,
        contact: String(contact || '').trim(),
        city: String(city || '').trim(),
        address: String(address || '').trim(),
        gstin: cleanGstin,
        openingBalance: {
            amount: rupees(openCents),
            side: openingSide,
            date: finalOpenDate
        },
        rateCard: normalizedCard,
        createdBy: req.user?._id
    });

    await safeAudit(companyId, `Vendor registered: ${vendor.name}`, 'OutsideVendor', vendor._id, req.user?._id);
    res.status(201).json({ success: true, vendor });
});

// @desc    Update Outside Vendor details, rate card, and opening balance
// @route   PUT /api/outside-fleet/vendors/:id
// @access  Private/Admin/Executive
const updateVendor = asyncHandler(async (req, res) => {
    const vendor = await OutsideVendor.findOne({ _id: req.params.id, ...req.tenantFilter });
    if (!vendor) {
        res.status(404);
        throw new Error('Vendor not found');
    }
    if (vendor.type === 'casual') {
        res.status(400);
        throw new Error('Casual Hire Account cannot be modified directly.');
    }

    const {
        name,
        mobile = '',
        contact = '',
        city = '',
        address = '',
        gstin = '',
        openingAmount = 0,
        openingSide = 'cr',
        openingDate = '',
        card
    } = req.body;

    const cleanName = String(name || '').trim();
    if (!cleanName) {
        res.status(400);
        throw new Error('Enter the vendor name.');
    }

    const cleanMobile = String(mobile || '').trim();
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const others = await OutsideVendor.find({ company: vendor.company, _id: { $ne: vendor._id } }).lean();
    const duplicate = others.find(
        (v) =>
            normSymbol(v.name) === normSymbol(cleanName) ||
            (cleanMobile && v.mobile === cleanMobile) ||
            (cleanGstin && v.gstin === cleanGstin)
    );
    if (duplicate) {
        res.status(400);
        throw new Error('A vendor already exists with this name, mobile or GSTIN.');
    }

    const normalizedCard = validateAndNormalizeRateCard(card);
    const openCents = cents(openingAmount || 0);
    if (!Number.isFinite(openCents) || openCents < 0 || !['cr', 'dr'].includes(openingSide)) {
        res.status(400);
        throw new Error('Enter a valid opening balance and balance type.');
    }
    const finalOpenDate =
        openingDate && VALID_DATE_RE.test(openingDate)
            ? openingDate
            : vendor.openingBalance?.date || toISTDateStr(new Date());

    const prevAmount = cents(vendor.openingBalance?.amount || 0);
    const prevSide = vendor.openingBalance?.side || 'cr';
    const prevDate = vendor.openingBalance?.date || finalOpenDate;
    const openingChanged = prevAmount !== openCents || prevSide !== openingSide || prevDate !== finalOpenDate;

    if (openingChanged && prevAmount > 0) {
        const hasOpeningAlloc = await VendorBillAllocation.exists({
            company: vendor.company,
            $or: [{ targetId: vendor._id }, { voucherId: vendor._id }]
        });
        if (hasOpeningAlloc) {
            res.status(400);
            throw new Error('Opening balance is already allocated to invoices. Keep the original balance and date.');
        }
    }

    const oldName = vendor.name;
    vendor.name = cleanName;
    vendor.normalizedName = normNameKey(cleanName);
    vendor.mobile = cleanMobile;
    vendor.contact = String(contact || '').trim();
    vendor.city = String(city || '').trim();
    vendor.address = String(address || '').trim();
    vendor.gstin = cleanGstin;
    vendor.rateCard = normalizedCard;
    vendor.openingBalance = {
        amount: rupees(openCents),
        side: openingSide,
        date: finalOpenDate
    };
    await vendor.save();

    if (oldName !== cleanName) {
        await Promise.all([
            Vehicle.updateMany({ company: vendor.company, vendorRef: vendor._id }, { $set: { ownerName: cleanName } }),
            VendorPayment.updateMany({ company: vendor.company, vendorRef: vendor._id }, { $set: { vendorName: cleanName } }),
            VendorBill.updateMany({ company: vendor.company, vendorRef: vendor._id }, { $set: { vendorName: cleanName } })
        ]);
    }

    if (openingChanged) {
        await safeAudit(
            vendor.company,
            `Opening balance corrected for ${vendor.name}`,
            'OutsideVendor',
            vendor._id,
            req.user?._id,
            { amount: rupees(prevAmount), side: prevSide, date: prevDate },
            { amount: rupees(openCents), side: openingSide, date: finalOpenDate }
        );
    }

    res.json({ success: true, vendor });
});

// @desc    Create Shared Outside Event Category
// @route   POST /api/outside-fleet/events
// @access  Private/Admin/Executive
const createSharedEvent = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.body.companyId;
    const cleanName = String(req.body.name || '').trim();
    if (!companyId || !cleanName) {
        res.status(400);
        throw new Error('Event name is required.');
    }
    if (normSymbol(cleanName) === 'regularsupply') {
        res.status(400);
        throw new Error('Regular supply is built-in.');
    }
    const existing = await OutsideEventCategory.find({ company: companyId }).lean();
    if (existing.some((t) => normSymbol(t.name) === normSymbol(cleanName))) {
        res.status(400);
        throw new Error('Use a new event name or restore an archived one.');
    }
    const event = await OutsideEventCategory.create({
        company: companyId,
        name: cleanName,
        normalizedName: normSymbol(cleanName),
        closed: false,
        createdBy: req.user?._id
    });
    clearOutsideWorkspaceCache(companyId);
    res.status(201).json({ success: true, event });
});

// @desc    Archive or Restore a Shared Outside Event Category
// @route   PATCH /api/outside-fleet/events/:id/toggle
// @access  Private/Admin/Executive
const toggleSharedEvent = asyncHandler(async (req, res) => {
    const ev = await OutsideEventCategory.findOne({ _id: req.params.id, ...req.tenantFilter });
    if (!ev) {
        res.status(404);
        throw new Error('Shared event category not found');
    }
    ev.closed = !ev.closed;
    await ev.save();
    clearOutsideWorkspaceCache(ev.company);
    res.json({ success: true, event: ev });
});

async function upsertRememberedCar(vendorId, { plate, model, driver, mobile }) {
    const cleanPlate = String(plate || '').trim().toUpperCase();
    const np = normPlate(cleanPlate);
    if (!vendorId || !np || np === 'OUTSIDECAR') return;
    const vendor = await OutsideVendor.findById(vendorId);
    if (!vendor || vendor.type === 'casual') return;

    const list = vendor.rememberedCars || [];
    const idx = list.findIndex((c) => normPlate(c.plate) === np);
    const carData = {
        plate: cleanPlate,
        model: String(model || '').trim(),
        driver: String(driver || '').trim(),
        mobile: String(mobile || '').trim()
    };
    if (idx >= 0) {
        vendor.rememberedCars[idx].plate = carData.plate;
        if (carData.model) vendor.rememberedCars[idx].model = carData.model;
        if (carData.driver) vendor.rememberedCars[idx].driver = carData.driver;
        if (carData.mobile) vendor.rememberedCars[idx].mobile = carData.mobile;
    } else {
        vendor.rememberedCars.push(carData);
    }
    await vendor.save();
}

// @desc    Create a Daily Outside Fleet Duty (Buy or Sell)
// @route   POST /api/outside-fleet/duties
// @access  Private/Admin/Executive
const createDuty = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.body.companyId;
    const {
        vendorId,
        isCasual = false,
        provider = '',
        casualMode = 'unbilled',
        casualPaymentMode = 'Cash',
        casualBankAccountId = null,
        date,
        client,
        plate,
        model,
        driver = '',
        mobile = '',
        side = 'buy',
        service = '',
        dropLocation = '',
        workBasis = 'Fix Basis',
        category = 'Regular supply',
        saveCategoryForAll = false,
        amount,
        revenue = null,
        cardRate = null,
        carTypeName = '',
        tourType = '',
        remarks = ''
    } = req.body;

    if (!companyId || !date || !VALID_DATE_RE.test(date) || !String(client || '').trim() || !String(plate || '').trim() || !String(model || '').trim()) {
        res.status(400);
        throw new Error('Complete all required fields with valid date, client, vehicle plate, and model.');
    }

    const amountCents = cents(amount);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
        res.status(400);
        throw new Error('Agreed amount must be greater than zero.');
    }
    if (!['buy', 'sell'].includes(side)) {
        res.status(400);
        throw new Error('Invalid transaction side.');
    }

    let vendorDoc = null;
    const effectiveSide = isCasual ? 'buy' : side;
    if (isCasual) {
        if (!String(provider || '').trim()) {
            res.status(400);
            throw new Error('Enter the one-time provider name.');
        }
        vendorDoc = await ensureVendorByName(companyId, 'Casual Hire Account', {
            type: 'casual',
            code: 'C-001',
            userId: req.user?._id
        });
    } else {
        vendorDoc = await OutsideVendor.findOne({ _id: vendorId, company: companyId });
        if (!vendorDoc) {
            res.status(404);
            throw new Error('Select or register a valid vendor.');
        }
    }

    let finalCategory = String(category || 'Regular supply').trim() || 'Regular supply';
    if (normSymbol(finalCategory) !== 'regularsupply') {
        const existingCat = await OutsideEventCategory.findOne({
            company: companyId,
            normalizedName: normSymbol(finalCategory)
        });
        if (existingCat) {
            finalCategory = existingCat.name;
            if (saveCategoryForAll && existingCat.closed) {
                existingCat.closed = false;
                await existingCat.save();
            }
        } else if (saveCategoryForAll) {
            await OutsideEventCategory.create({
                company: companyId,
                name: finalCategory,
                normalizedName: normSymbol(finalCategory),
                closed: false,
                createdBy: req.user?._id
            }).catch(() => {});
        }
    }

    const cleanPlate = String(plate).split('#')[0].trim().toUpperCase();
    const internalCarNumber = `${cleanPlate}#${date}#${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
    const amtRupees = rupees(amountCents);
    const revRupees = effectiveSide === 'buy' && revenue !== null && revenue !== '' ? rupees(cents(revenue)) : null;
    const sellVoucherNumber = effectiveSide === 'sell' ? await getNextPaymentVoucherNumber(companyId, 'sell') : '';

    const vehicle = new Vehicle({
        carNumber: internalCarNumber,
        model: String(model).trim(),
        permitType: 'Contract',
        carType: 'Other',
        company: companyId,
        isOutsideCar: true,
        status: 'active',
        vehicleSource: 'External',
        transactionType: effectiveSide === 'sell' ? 'Sell' : 'Buy',
        workBasis: workBasis || 'Fix Basis',
        vendorRef: vendorDoc._id,
        ownerName: vendorDoc.name,
        provider: isCasual ? String(provider).trim() : '',
        category: finalCategory,
        property: String(client).trim(),
        driverName: String(driver || '').trim(),
        driverMobile: String(mobile || '').trim(),
        dutyType: String(service || '').trim(),
        dropLocation: String(dropLocation || '').trim(),
        remarks: String(remarks || '').trim(),
        dutyAmount: amtRupees,
        buyAmount: effectiveSide === 'buy' ? amtRupees : 0,
        sellAmount: effectiveSide === 'sell' ? amtRupees : 0,
        revenue: revRupees,
        cardRate: effectiveSide === 'buy' && cardRate !== null && cardRate !== '' ? Number(cardRate) : null,
        carTypeName: String(carTypeName || '').trim(),
        tourType: String(tourType || '').trim(),
        sellVoucherNumber,
        createdAt: new Date(`${date}T12:00:00Z`)
    });

    await vehicle.save();
    await upsertRememberedCar(vendorDoc._id, { plate: cleanPlate, model, driver, mobile });

    // Optional instant finalization for casual one-time hires
    let createdBill = null;
    if (isCasual && (casualMode === 'bill' || casualMode === 'paid')) {
        const casualCount = await VendorBill.countDocuments({ company: companyId, vendorRef: vendorDoc._id });
        const billNo = `CASUAL-${String(casualCount + 1).padStart(4, '0')}`;
        createdBill = await VendorBill.create({
            company: companyId,
            vendorRef: vendorDoc._id,
            vendorName: vendorDoc.name,
            payeeName: String(provider).trim(),
            number: billNo,
            normalizedNumber: normSymbol(billNo),
            date,
            serviceMonth: date.slice(0, 7),
            dutyIds: [vehicle._id],
            categories: [finalCategory],
            baseAmount: amtRupees,
            adjustmentAmount: 0,
            grossAmount: amtRupees,
            faceAmount: amtRupees,
            offsetAtBill: 0,
            held: false,
            note: 'One-time hire',
            createdBy: req.user?._id
        });
        await Vehicle.updateOne({ _id: vehicle._id }, { $set: { billRef: createdBill._id } });

        if (casualMode === 'paid') {
            const payMode = normalizePaymentMode(casualPaymentMode);
            const voucherNumber = await getNextPaymentVoucherNumber(companyId, 'payment');
            const isOtherMode = payMode === 'Other' || payMode === 'Others';
            const bankAcc = !isOtherMode && payMode !== 'Cash' && casualBankAccountId ? casualBankAccountId : null;

            const payment = await VendorPayment.create({
                company: companyId,
                vendorRef: vendorDoc._id,
                vendorName: vendorDoc.name,
                voucherNumber,
                kind: 'payment',
                date: new Date(`${date}T12:00:00Z`),
                paymentType: 'Paid',
                amount: amtRupees,
                paymentMode: payMode,
                bankAccount: bankAcc,
                paidBy: isOtherMode ? 'Others' : 'Company',
                notes: `One-time hire · ${String(provider).trim()}`,
                createdBy: req.user?._id
            });

            if (payment.paidBy === 'Company') {
                await recordFinancialTransaction({
                    companyId,
                    sourceId: payment._id,
                    sourceType: 'VendorPayment',
                    amount: payment.amount,
                    date: payment.date,
                    paymentMode: payMode,
                    bankAccountId: bankAcc,
                    type: 'OUT',
                    category: 'Vendor Settlement',
                    description: `Outside Fleet Settlement (Paid to ${String(provider).trim()} · ${vendorDoc.name})`,
                    vendorName: String(provider).trim(),
                    reference: voucherNumber,
                    user: req.user?._id,
                    paidBy: 'Company'
                });
            }

            await VendorBillAllocation.create({
                company: companyId,
                vendorRef: vendorDoc._id,
                voucherKind: 'payment',
                voucherId: payment._id,
                targetKind: 'bill',
                targetId: createdBill._id,
                amount: amtRupees,
                date,
                createdBy: req.user?._id
            });
        }
    }

    res.status(201).json({ success: true, dutyId: vehicle._id, bill: createdBill });
});

// @desc    Update an unbilled Buy Duty
// @route   PUT /api/outside-fleet/duties/:id
// @access  Private/Admin/Executive
const updateDuty = asyncHandler(async (req, res) => {
    const vehicle = await Vehicle.findOne({ _id: req.params.id, ...req.tenantFilter, isOutsideCar: true });
    if (!vehicle) {
        res.status(404);
        throw new Error('Duty record not found');
    }
    if (vehicle.billRef || resolveDutySide(vehicle) !== 'buy' || (req.body.side && req.body.side !== 'buy')) {
        res.status(400);
        throw new Error('Only unbilled buy entries can be edited.');
    }

    const {
        vendorId,
        isCasual = false,
        provider = '',
        date,
        client,
        plate,
        model,
        driver = '',
        mobile = '',
        service = '',
        dropLocation = '',
        workBasis = 'Fix Basis',
        category = 'Regular supply',
        saveCategoryForAll = false,
        amount,
        revenue = null,
        cardRate = null,
        carTypeName = '',
        tourType = '',
        remarks = ''
    } = req.body;

    const amountCents = cents(amount);
    if (!date || !VALID_DATE_RE.test(date) || !String(client || '').trim() || !String(plate || '').trim() || !String(model || '').trim() || !Number.isFinite(amountCents) || amountCents <= 0) {
        res.status(400);
        throw new Error('Complete all required fields with a positive agreed amount.');
    }

    let vendorDoc = null;
    if (isCasual) {
        if (!String(provider || '').trim()) {
            res.status(400);
            throw new Error('Enter the one-time provider name.');
        }
        vendorDoc = await ensureVendorByName(vehicle.company, 'Casual Hire Account', { type: 'casual', code: 'C-001', userId: req.user?._id });
    } else {
        vendorDoc = await OutsideVendor.findOne({ _id: vendorId, company: vehicle.company });
        if (!vendorDoc) {
            res.status(404);
            throw new Error('Select a valid vendor.');
        }
    }

    let finalCategory = String(category || 'Regular supply').trim() || 'Regular supply';
    if (normSymbol(finalCategory) !== 'regularsupply') {
        const existingCat = await OutsideEventCategory.findOne({
            company: vehicle.company,
            normalizedName: normSymbol(finalCategory)
        });
        if (existingCat) {
            finalCategory = existingCat.name;
            if (saveCategoryForAll && existingCat.closed) {
                existingCat.closed = false;
                await existingCat.save();
            }
        } else if (saveCategoryForAll) {
            await OutsideEventCategory.create({
                company: vehicle.company,
                name: finalCategory,
                normalizedName: normSymbol(finalCategory),
                closed: false,
                createdBy: req.user?._id
            }).catch(() => {});
        }
    }

    const cleanPlate = String(plate).split('#')[0].trim().toUpperCase();
    const oldParts = String(vehicle.carNumber || '').split('#');
    const suffix = oldParts[2] || Math.random().toString(36).substring(2, 7).toUpperCase();
    const newCarNumber = `${cleanPlate}#${date}#${suffix}`;
    const amtRupees = rupees(amountCents);

    vehicle.carNumber = newCarNumber;
    vehicle.model = String(model).trim();
    vehicle.vendorRef = vendorDoc._id;
    vehicle.ownerName = vendorDoc.name;
    vehicle.provider = isCasual ? String(provider).trim() : '';
    vehicle.category = finalCategory;
    vehicle.property = String(client).trim();
    vehicle.driverName = String(driver || '').trim();
    vehicle.driverMobile = String(mobile || '').trim();
    vehicle.dutyType = String(service || '').trim();
    vehicle.dropLocation = String(dropLocation || '').trim();
    vehicle.workBasis = workBasis || 'Fix Basis';
    vehicle.remarks = String(remarks || '').trim();
    vehicle.dutyAmount = amtRupees;
    vehicle.buyAmount = amtRupees;
    vehicle.revenue = revenue !== null && revenue !== '' ? rupees(cents(revenue)) : null;
    vehicle.cardRate = cardRate !== null && cardRate !== '' ? Number(cardRate) : null;
    vehicle.carTypeName = String(carTypeName || '').trim();
    vehicle.tourType = String(tourType || '').trim();
    vehicle.createdAt = new Date(`${date}T12:00:00Z`);

    await vehicle.save();
    await upsertRememberedCar(vendorDoc._id, { plate: cleanPlate, model, driver, mobile });

    try {
        await syncFromVehicleUpdate(vehicle);
    } catch (syncErr) {
        console.error('[OutsideFleet] DRS/Booking update sync error:', syncErr.message);
    }

    res.json({ success: true, vehicle });
});

// @desc    Update Customer Revenue (for Margin Calculation) on a Buy Duty
// @route   PATCH /api/outside-fleet/duties/:id/revenue
// @access  Private/Admin/Executive
const updateDutyRevenue = asyncHandler(async (req, res) => {
    const vehicle = await Vehicle.findOne({ _id: req.params.id, ...req.tenantFilter, isOutsideCar: true });
    if (!vehicle) {
        res.status(404);
        throw new Error('Duty record not found');
    }
    const rawRev = req.body.revenue;
    if (rawRev === null || rawRev === undefined || rawRev === '') {
        vehicle.revenue = null;
    } else {
        const revCents = cents(rawRev);
        if (!Number.isFinite(revCents) || revCents < 0) {
            res.status(400);
            throw new Error('Enter a valid non-negative revenue amount.');
        }
        vehicle.revenue = rupees(revCents);
    }
    await vehicle.save();
    res.json({ success: true, revenue: vehicle.revenue });
});

// @desc    Delete an unbilled Duty (Buy unbilled or unallocated Sell)
// @route   DELETE /api/outside-fleet/duties/:id
// @access  Private/Admin/Executive
const deleteDuty = asyncHandler(async (req, res) => {
    const vehicle = await Vehicle.findOne({ _id: req.params.id, ...req.tenantFilter, isOutsideCar: true });
    if (!vehicle) {
        res.status(404);
        throw new Error('Duty record not found');
    }
    if (vehicle.billRef) {
        res.status(400);
        throw new Error('Cannot delete a billed duty. This duty is linked to a Final Vendor Bill.');
    }
    const side = resolveDutySide(vehicle);
    if (side === 'sell') {
        const hasAlloc = await VendorBillAllocation.exists({ company: vehicle.company, voucherId: vehicle._id });
        if (hasAlloc) {
            res.status(400);
            throw new Error('Cannot delete a sell settlement that is allocated to a vendor bill.');
        }
    }

    try {
        await syncFromVehicleDelete(vehicle);
    } catch (syncErr) {
        console.error('[OutsideFleet] DRS/Booking delete sync error:', syncErr.message);
    }
    await Vehicle.deleteOne({ _id: vehicle._id });
    res.json({ success: true, message: 'Unbilled duty deleted.' });
});

// @desc    Create Final Vendor Bill (atomically locks unbilled Buy duties + applies Sell offsets)
// @route   POST /api/outside-fleet/bills
// @access  Private/Admin/Executive
const createFinalBill = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.body.companyId;
    const { vendorId, number, date, serviceMonth = '', serviceRange = '', reason = '', presented = '', note = '', held } = req.body;

    let dutyIds = req.body.dutyIds || [];
    let offsetVoucherIds = req.body.offsetVoucherIds || [];
    if (typeof dutyIds === 'string') dutyIds = JSON.parse(dutyIds);
    if (typeof offsetVoucherIds === 'string') offsetVoucherIds = JSON.parse(offsetVoucherIds);

    const cleanNumber = String(number || '').trim();
    if (!companyId || !vendorId || !cleanNumber || !date || !VALID_DATE_RE.test(date) || !Array.isArray(dutyIds) || !dutyIds.length) {
        res.status(400);
        throw new Error('Select vendor, at least one unbilled buy duty, invoice number and date.');
    }

    const vendorDoc = await OutsideVendor.findOne({ _id: vendorId, company: companyId });
    if (!vendorDoc) {
        res.status(404);
        throw new Error('Vendor account not found.');
    }
    if (vendorDoc.type === 'casual' && dutyIds.length > 1) {
        res.status(400);
        throw new Error('Create one bill per casual hire.');
    }

    const duplicateBill = await VendorBill.findOne({
        company: companyId,
        vendorRef: vendorDoc._id,
        normalizedNumber: normSymbol(cleanNumber)
    });
    if (duplicateBill) {
        res.status(400);
        throw new Error('This vendor invoice number already exists.');
    }

    // Load & validate selected Buy duties
    const uniqueDutyIds = [...new Set(dutyIds.map(String))];
    const duties = await Vehicle.find({
        _id: { $in: uniqueDutyIds },
        company: companyId,
        isOutsideCar: true,
        vendorRef: vendorDoc._id,
        billRef: null
    }).lean();

    if (duties.length !== uniqueDutyIds.length) {
        res.status(400);
        throw new Error('One or more selected duties were already billed or do not belong to this vendor.');
    }

    let baseCents = 0;
    const categorySet = new Set();
    for (const d of duties) {
        if (resolveDutySide(d) !== 'buy') {
            res.status(400);
            throw new Error('Only Buy duties can be included in a Vendor Bill.');
        }
        const dDate = getDutyDateStr(d);
        if (dDate > date) {
            res.status(400);
            throw new Error('Bill posting date cannot precede a selected duty date.');
        }
        baseCents += resolveDutyAmountPaise(d);
        categorySet.add((d.category || 'Regular supply').trim());
    }

    if (baseCents <= 0) {
        res.status(400);
        throw new Error('Selected duties must have a positive total.');
    }

    const deltaCents = cents(req.body.delta || 0);
    if (deltaCents !== 0 && !String(reason || '').trim()) {
        res.status(400);
        throw new Error('Give a reason for the invoice adjustment.');
    }
    const grossCents = baseCents + deltaCents;
    if (!(grossCents > 0)) {
        res.status(400);
        throw new Error('Gross bill total must be greater than zero.');
    }
    if (presented !== '' && presented !== null && presented !== undefined && cents(presented) !== grossCents) {
        res.status(400);
        throw new Error('Presented invoice total does not match the calculated face amount.');
    }

    // Validate sell voucher offsets <= bill date
    const selectedOffsets = [];
    for (const offId of [...new Set((offsetVoucherIds || []).map(String))]) {
        const info = await getVoucherFreePaise(companyId, vendorDoc._id, 'sell', offId);
        if (!info || info.freeCents <= 0 || info.date > date) continue;
        selectedOffsets.push({ id: offId, freeCents: info.freeCents, date: info.date });
    }
    selectedOffsets.sort((a, b) => a.date.localeCompare(b.date));

    const attachment = req.file
        ? {
              url: `/uploads/vendor-bills/${req.file.filename}`,
              name: req.file.originalname,
              mimeType: req.file.mimetype,
              size: req.file.size
          }
        : { url: '', name: '', mimeType: '', size: 0 };

    const bill = await VendorBill.create({
        company: companyId,
        vendorRef: vendorDoc._id,
        vendorName: vendorDoc.name,
        payeeName: duties[0]?.provider || '',
        number: cleanNumber,
        normalizedNumber: normSymbol(cleanNumber),
        date,
        serviceMonth: serviceMonth || date.slice(0, 7),
        serviceRange,
        dutyIds: uniqueDutyIds,
        categories: Array.from(categorySet),
        baseAmount: rupees(baseCents),
        adjustmentAmount: rupees(deltaCents),
        adjustmentReason: String(reason || '').trim(),
        grossAmount: rupees(grossCents),
        faceAmount: rupees(grossCents),
        offsetAtBill: 0,
        held: held === true || held === 'true' || held === 'on',
        note: String(note || '').trim(),
        attachment,
        createdBy: req.user?._id
    });

    // Atomic conditional lock to prevent double billing under concurrent requests
    const lockRes = await Vehicle.updateMany(
        { _id: { $in: uniqueDutyIds }, company: companyId, billRef: null },
        { $set: { billRef: bill._id } }
    );
    if (lockRes.modifiedCount !== uniqueDutyIds.length) {
        // Compensating rollback
        await Vehicle.updateMany({ billRef: bill._id }, { $set: { billRef: null } });
        await VendorBill.deleteOne({ _id: bill._id });
        res.status(409);
        throw new Error('Concurrency conflict: one of these duties was just billed.');
    }

    let remainingCents = grossCents;
    let totalOffsetCents = 0;
    for (const off of selectedOffsets) {
        if (remainingCents <= 0) break;
        const takeCents = Math.min(remainingCents, off.freeCents);
        if (takeCents > 0) {
            await VendorBillAllocation.create({
                company: companyId,
                vendorRef: vendorDoc._id,
                voucherKind: 'sell',
                voucherId: off.id,
                targetKind: 'bill',
                targetId: bill._id,
                amount: rupees(takeCents),
                date,
                createdBy: req.user?._id
            });
            remainingCents -= takeCents;
            totalOffsetCents += takeCents;
        }
    }

    if (totalOffsetCents > 0) {
        bill.offsetAtBill = rupees(totalOffsetCents);
        await bill.save();
    }

    await safeAudit(companyId, `Final bill posted: ${bill.number} (${vendorDoc.name})`, 'VendorBill', bill._id, req.user?._id);
    res.status(201).json({ success: true, bill });
});

// @desc    Hold or release payment hold on a Vendor Bill
// @route   PATCH /api/outside-fleet/bills/:id/hold
// @access  Private/Admin/Executive
const toggleBillHold = asyncHandler(async (req, res) => {
    const bill = await VendorBill.findOne({ _id: req.params.id, ...req.tenantFilter });
    if (!bill) {
        res.status(404);
        throw new Error('Vendor bill not found');
    }
    bill.held = !bill.held;
    await bill.save();
    await safeAudit(bill.company, `${bill.held ? 'Bill placed on hold' : 'Bill released from hold'}: ${bill.number}`, 'VendorBill', bill._id, req.user?._id);
    res.json({ success: true, held: bill.held, bill });
});

// @desc    Attach or replace PDF/image file on a Vendor Bill
// @route   PATCH /api/outside-fleet/bills/:id/attachment
// @access  Private/Admin/Executive
const replaceBillAttachment = asyncHandler(async (req, res) => {
    const bill = await VendorBill.findOne({ _id: req.params.id, ...req.tenantFilter });
    if (!bill) {
        res.status(404);
        throw new Error('Vendor bill not found');
    }
    if (!req.file) {
        res.status(400);
        throw new Error('Choose a PDF or image file.');
    }
    bill.attachment = {
        url: `/uploads/vendor-bills/${req.file.filename}`,
        name: req.file.originalname,
        mimeType: req.file.mimetype,
        size: req.file.size
    };
    await bill.save();
    clearOutsideWorkspaceCache(bill.company);
    res.json({ success: true, attachment: bill.attachment });
});

// @desc    Record Vendor Payment / Advance / Receipt (with optional Bill Allocations + Bank/Cash Book sync)
// @route   POST /api/outside-fleet/payments
// @access  Private/Admin/Executive
const createPaymentVoucher = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.body.companyId;
    const {
        vendorId,
        date,
        amount,
        kind = 'payment', // 'payment' | 'advance' | 'receipt'
        method = 'Bank transfer',
        bankAccountId = null,
        paidBy = 'Company',
        ref = '',
        note = '',
        allocations = []
    } = req.body;

    if (!companyId || !vendorId || !date || !VALID_DATE_RE.test(date)) {
        res.status(400);
        throw new Error('Select vendor, valid date, and positive payment amount.');
    }
    const vendorDoc = await OutsideVendor.findOne({ _id: vendorId, company: companyId });
    if (!vendorDoc) {
        res.status(404);
        throw new Error('Vendor account not found.');
    }
    const amountCents = cents(amount);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
        res.status(400);
        throw new Error('Payment amount must be greater than zero.');
    }
    if (!['payment', 'advance', 'receipt'].includes(kind)) {
        res.status(400);
        throw new Error('Invalid payment kind.');
    }

    const plan = [];
    if (kind === 'payment') {
        if (!Array.isArray(allocations) || !allocations.length) {
            res.status(400);
            throw new Error('Select invoices/opening dues to pay, or record an Advance.');
        }
        if (vendorDoc.type === 'casual' && allocations.length !== 1) {
            res.status(400);
            throw new Error('Select one casual bill for this payment.');
        }
        let remainingCents = amountCents;
        for (const item of allocations) {
            if (remainingCents <= 0) break;
            const tKind = item.targetKind === 'opening_cr' ? 'opening_cr' : 'bill';
            const rem = await getInvoiceRemainingPaise(companyId, vendorDoc._id, tKind, item.targetId);
            if (!rem || rem.held || rem.dueCents <= 0 || rem.date > date) {
                res.status(400);
                throw new Error('Selected bill is held, already settled, or dated after this payment.');
            }
            const takeCents = Math.min(remainingCents, rem.dueCents);
            if (takeCents > 0) {
                plan.push({ targetKind: tKind, targetId: item.targetId, targetDate: rem.date, amountCents: takeCents });
                remainingCents -= takeCents;
            }
        }
        if (remainingCents !== 0 || !plan.length) {
            res.status(400);
            throw new Error('Payment amount exceeds selected bill dues. Reduce amount or record an Advance voucher.');
        }
    }

    const payMode = normalizePaymentMode(method);
    const isOtherMode = payMode === 'Others' || payMode === 'Other' || paidBy === 'Others';
    const effectivePaidBy = isOtherMode ? 'Others' : 'Company';
    const safeBankId = !isOtherMode && payMode !== 'Cash' && bankAccountId ? bankAccountId : null;
    const voucherNumber = await getNextPaymentVoucherNumber(companyId, kind);

    const payment = await VendorPayment.create({
        company: companyId,
        vendorRef: vendorDoc._id,
        vendorName: vendorDoc.name,
        voucherNumber,
        kind,
        date: new Date(`${date}T12:00:00Z`),
        paymentType: kind === 'receipt' ? 'Received' : 'Paid',
        amount: rupees(amountCents),
        paymentMode: payMode,
        bankAccount: safeBankId,
        paidBy: effectivePaidBy,
        referenceNumber: String(ref || '').trim(),
        notes: String(note || '').trim(),
        createdBy: req.user?._id
    });

    if (effectivePaidBy === 'Company') {
        await recordFinancialTransaction({
            companyId,
            sourceId: payment._id,
            sourceType: 'VendorPayment',
            amount: payment.amount,
            date: payment.date,
            paymentMode: payMode,
            bankAccountId: safeBankId,
            type: payment.paymentType === 'Paid' ? 'OUT' : 'IN',
            category: 'Vendor Settlement',
            description: `Outside Fleet Settlement (${payment.paymentType === 'Paid' ? 'Paid to' : 'Received from'} ${vendorDoc.name})`,
            vendorName: vendorDoc.name,
            reference: payment.referenceNumber || voucherNumber,
            user: req.user?._id,
            paidBy: 'Company'
        });
    }

    for (const a of plan) {
        const effDate = date >= a.targetDate ? date : a.targetDate;
        await VendorBillAllocation.create({
            company: companyId,
            vendorRef: vendorDoc._id,
            voucherKind: kind,
            voucherId: payment._id,
            targetKind: a.targetKind,
            targetId: a.targetId,
            amount: rupees(a.amountCents),
            date: effDate,
            createdBy: req.user?._id
        });
    }

    await safeAudit(companyId, `${voucherNumber} recorded for ${vendorDoc.name}`, 'VendorPayment', payment._id, req.user?._id);
    res.status(201).json({ success: true, payment });
});

// @desc    Update Vendor Payment Voucher & Sync Bank/Cash Book
// @route   PUT /api/outside-fleet/payments/:id
// @access  Private/Admin/Executive
const updatePaymentVoucher = asyncHandler(async (req, res) => {
    const payment = await VendorPayment.findOne({ _id: req.params.id, ...req.tenantFilter });
    if (!payment) {
        res.status(404);
        throw new Error('Payment record not found');
    }
    const { date, amount, method, bankAccountId, paidBy, ref, note } = req.body;
    const newCents = amount !== undefined ? cents(amount) : cents(payment.amount);
    if (!Number.isFinite(newCents) || newCents <= 0) {
        res.status(400);
        throw new Error('Valid positive amount is required.');
    }

    const existingAllocs = await VendorBillAllocation.find({ company: payment.company, voucherId: payment._id }).lean();
    const allocatedCents = existingAllocs.reduce((sum, a) => sum + cents(a.amount), 0);
    if (newCents < allocatedCents) {
        res.status(400);
        throw new Error(`₹${rupees(allocatedCents)} of this voucher is already allocated to bills; amount cannot be lower.`);
    }

    if (date && VALID_DATE_RE.test(date)) payment.date = new Date(`${date}T12:00:00Z`);
    payment.amount = rupees(newCents);
    if (method) payment.paymentMode = normalizePaymentMode(method);
    const isOtherMode = payment.paymentMode === 'Others' || payment.paymentMode === 'Other' || paidBy === 'Others';
    payment.paidBy = isOtherMode ? 'Others' : 'Company';
    if (bankAccountId !== undefined) {
        payment.bankAccount = !isOtherMode && payment.paymentMode !== 'Cash' && bankAccountId ? bankAccountId : null;
    }
    if (ref !== undefined) payment.referenceNumber = String(ref || '').trim();
    if (note !== undefined) payment.notes = String(note || '').trim();
    await payment.save();

    if (payment.paidBy === 'Company') {
        await updateFinancialTransaction({
            companyId: payment.company,
            sourceId: payment._id,
            sourceType: 'VendorPayment',
            amount: payment.amount,
            date: payment.date,
            paymentMode: payment.paymentMode,
            bankAccountId: payment.bankAccount,
            type: payment.paymentType === 'Paid' ? 'OUT' : 'IN',
            category: 'Vendor Settlement',
            description: `Outside Fleet Settlement (${payment.paymentType === 'Paid' ? 'Paid to' : 'Received from'} ${payment.vendorName})`,
            vendorName: payment.vendorName,
            reference: payment.referenceNumber || payment.voucherNumber || '',
            receiptPhoto: payment.receiptPhoto || '',
            user: req.user?._id,
            paidBy: 'Company'
        });
    } else {
        await removeFinancialTransaction({ sourceId: payment._id, sourceType: 'VendorPayment', companyId: payment.company });
    }

    res.json({ success: true, payment });
});

// @desc    Delete Vendor Payment & Sync Bank/Cash Book + Release Allocations
// @route   DELETE /api/outside-fleet/payments/:id
// @access  Private/Admin/Executive
const deletePaymentVoucher = asyncHandler(async (req, res) => {
    const payment = await VendorPayment.findOne({ _id: req.params.id, ...req.tenantFilter });
    if (!payment) {
        res.status(404);
        throw new Error('Payment record not found');
    }
    await removeFinancialTransaction({ sourceId: payment._id, sourceType: 'VendorPayment', companyId: payment.company });
    await VendorBillAllocation.deleteMany({ company: payment.company, voucherId: payment._id });
    await VendorPayment.deleteOne({ _id: payment._id });
    await safeAudit(payment.company, `Payment deleted: ${payment.voucherNumber || payment._id}`, 'VendorPayment', payment._id, req.user?._id);
    res.json({ success: true, message: 'Vendor payment removed.' });
});

// @desc    Allocate Existing Unused Settlement / Advance / Sell Credit to Invoice or Cr Opening
// @route   POST /api/outside-fleet/allocations
// @access  Private/Admin/Executive
const createAllocation = asyncHandler(async (req, res) => {
    const companyId = req.tenantFilter?.company || req.body.companyId;
    const { vendorId, date, voucherKind, voucherId, targetKind = 'bill', targetId, amount } = req.body;

    if (!companyId || !vendorId || !date || !VALID_DATE_RE.test(date) || !voucherId || !targetId) {
        res.status(400);
        throw new Error('Select vendor, voucher, invoice, date, and amount.');
    }

    const amountCents = cents(amount);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
        res.status(400);
        throw new Error('Allocation amount must be greater than zero.');
    }

    const [vInfo, tInfo] = await Promise.all([
        getVoucherFreePaise(companyId, vendorId, voucherKind, voucherId),
        getInvoiceRemainingPaise(companyId, vendorId, targetKind, targetId)
    ]);

    if (!vInfo || !tInfo || tInfo.held) {
        res.status(400);
        throw new Error('Selected credit voucher or invoice cannot be allocated.');
    }
    if (date < vInfo.date || date < tInfo.date) {
        res.status(400);
        throw new Error('Allocation date cannot precede the voucher or invoice date.');
    }
    if (amountCents > vInfo.freeCents || amountCents > tInfo.dueCents) {
        res.status(400);
        throw new Error('Allocation exceeds available voucher credit or invoice due.');
    }

    const allocation = await VendorBillAllocation.create({
        company: companyId,
        vendorRef: vendorId,
        voucherKind,
        voucherId,
        targetKind,
        targetId,
        amount: rupees(amountCents),
        date,
        createdBy: req.user?._id
    });

    await safeAudit(companyId, `Allocated ₹${rupees(amountCents)} to bill`, 'VendorBillAllocation', allocation._id, req.user?._id);
    res.status(201).json({ success: true, allocation });
});

module.exports = {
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
};
