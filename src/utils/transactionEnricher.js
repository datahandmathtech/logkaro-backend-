const mongoose = require('mongoose');
const Maintenance = require('../models/Maintenance');
const Fuel = require('../models/Fuel');
const BorderTax = require('../models/BorderTax');
const Parking = require('../models/Parking');
const VendorPayment = require('../models/VendorPayment');
const Vehicle = require('../models/Vehicle');
const Attendance = require('../models/Attendance');
const Advance = require('../models/Advance');
const LedgerEntry = require('../models/LedgerEntry');

const toIdStr = (val) => (val ? String(val) : '');

/**
 * Bulk-hydrates `vendorName` and receipt/bill/fuel photos (`paymentScreenshot` & `receiptPhoto`)
 * onto BankTransaction / CashTransaction plain objects from their linked source documents.
 */
const enrichTransactionsWithSources = async (transactions = [], options = {}) => {
    if (!Array.isArray(transactions) || transactions.length === 0) return transactions;

    const {
        photoField = 'paymentScreenshot',
        fallbackPhotoField = 'receiptPhoto'
    } = options;

    const idsByType = {
        Maintenance: new Set(),
        Fuel: new Set(),
        BorderTax: new Set(),
        Parking: new Set(),
        Fastag: new Set(),
        VendorPayment: new Set(),
        Expense: new Set(),
        Advance: new Set(),
        LedgerEntry: new Set(),
        Untyped: new Set()
    };

    for (const tx of transactions) {
        const sid = toIdStr(tx.sourceId);
        if (!sid || !mongoose.Types.ObjectId.isValid(sid)) continue;
        const sType = tx.sourceType || '';
        if (idsByType[sType]) {
            idsByType[sType].add(sid);
        } else if (!sType) {
            idsByType.Untyped.add(sid);
        }
    }

    // Legacy Maintenance/Vendor/Fuel entries sometimes omitted sourceType
    if (idsByType.Untyped.size > 0) {
        for (const id of idsByType.Untyped) {
            idsByType.Maintenance.add(id);
            idsByType.Fuel.add(id);
            idsByType.BorderTax.add(id);
            idsByType.Parking.add(id);
            idsByType.VendorPayment.add(id);
        }
    }

    const toObjIds = (set) => Array.from(set).map((id) => new mongoose.Types.ObjectId(id));

    const [
        maintDocs,
        fuelDocs,
        borderDocs,
        parkingDocs,
        vendorPayDocs,
        fastagVehicles,
        attendanceExpenseDocs,
        advanceDocs,
        ledgerDocs
    ] = await Promise.all([
        idsByType.Maintenance.size > 0
            ? Maintenance.find({ _id: { $in: toObjIds(idsByType.Maintenance) } })
                .select('garageName billPhoto billNumber')
                .lean()
            : [],
        idsByType.Fuel.size > 0
            ? Fuel.find({ _id: { $in: toObjIds(idsByType.Fuel) } })
                .select('stationName slipPhoto fuelType driver')
                .lean()
            : [],
        idsByType.BorderTax.size > 0
            ? BorderTax.find({ _id: { $in: toObjIds(idsByType.BorderTax) } })
                .select('borderName receiptPhoto')
                .lean()
            : [],
        idsByType.Parking.size > 0
            ? Parking.find({ _id: { $in: toObjIds(idsByType.Parking) } })
                .select('location receiptPhoto notes driver')
                .lean()
            : [],
        idsByType.VendorPayment.size > 0
            ? VendorPayment.find({ _id: { $in: toObjIds(idsByType.VendorPayment) } })
                .select('vendorName receiptPhoto referenceNumber')
                .lean()
            : [],
        idsByType.Fastag.size > 0
            ? Vehicle.find({ 'fastagHistory._id': { $in: toObjIds(idsByType.Fastag) } })
                .select('carNumber fastagHistory._id fastagHistory.receiptPhoto')
                .lean()
            : [],
        idsByType.Expense.size > 0
            ? Attendance.find({
                $or: [
                    { 'pendingExpenses._id': { $in: toObjIds(idsByType.Expense) } },
                    { _id: { $in: toObjIds(idsByType.Expense) } }
                ]
            })
                .select('pendingExpenses fuel parking')
                .lean()
            : [],
        idsByType.Advance.size > 0
            ? Advance.find({ _id: { $in: toObjIds(idsByType.Advance) } })
                .select('driverName remark')
                .lean()
            : [],
        idsByType.LedgerEntry.size > 0
            ? LedgerEntry.find({ _id: { $in: toObjIds(idsByType.LedgerEntry) } })
                .populate('client', 'name agencyName')
                .select('client description')
                .lean()
            : []
    ]);

    const maintMap = new Map(maintDocs.map((d) => [toIdStr(d._id), d]));
    const fuelMap = new Map(fuelDocs.map((d) => [toIdStr(d._id), d]));
    const borderMap = new Map(borderDocs.map((d) => [toIdStr(d._id), d]));
    const parkingMap = new Map(parkingDocs.map((d) => [toIdStr(d._id), d]));
    const vendorPayMap = new Map(vendorPayDocs.map((d) => [toIdStr(d._id), d]));
    const advanceMap = new Map(advanceDocs.map((d) => [toIdStr(d._id), d]));
    const ledgerMap = new Map(ledgerDocs.map((d) => [toIdStr(d._id), d]));

    const fastagMap = new Map();
    for (const v of fastagVehicles) {
        for (const h of (v.fastagHistory || [])) {
            fastagMap.set(toIdStr(h._id), { ...h, carNumber: v.carNumber });
        }
    }

    const expenseMap = new Map();
    for (const att of attendanceExpenseDocs) {
        for (const pe of (att.pendingExpenses || [])) {
            expenseMap.set(toIdStr(pe._id), pe);
        }
        expenseMap.set(toIdStr(att._id), att);
    }

    return transactions.map((rawTx) => {
        const tx = typeof rawTx.toObject === 'function' ? rawTx.toObject() : { ...rawTx };
        const sid = toIdStr(tx.sourceId);
        const sType = tx.sourceType || '';

        let vendorName = (tx.vendorName || '').trim();
        let photo = (tx[photoField] || tx[fallbackPhotoField] || '').trim();

        const pickMaint = (!sType || sType === 'Maintenance') ? maintMap.get(sid) : null;
        const pickFuel = (!sType || sType === 'Fuel') ? fuelMap.get(sid) : null;
        const pickBorder = (!sType || sType === 'BorderTax') ? borderMap.get(sid) : null;
        const pickParking = (!sType || sType === 'Parking') ? parkingMap.get(sid) : null;
        const pickVendorPay = (!sType || sType === 'VendorPayment') ? vendorPayMap.get(sid) : null;
        const pickFastag = sType === 'Fastag' ? fastagMap.get(sid) : null;
        const pickExpense = sType === 'Expense' ? expenseMap.get(sid) : null;
        const pickAdvance = sType === 'Advance' ? advanceMap.get(sid) : null;
        const pickLedger = sType === 'LedgerEntry' ? ledgerMap.get(sid) : null;

        if (pickMaint) {
            if (!vendorName && pickMaint.garageName) vendorName = pickMaint.garageName.trim();
            if (!photo && pickMaint.billPhoto) photo = pickMaint.billPhoto.trim();
            if (!tx.reference && pickMaint.billNumber) tx.reference = pickMaint.billNumber;
        }
        if (pickFuel) {
            if (!vendorName && pickFuel.stationName) vendorName = pickFuel.stationName.trim();
            if (!photo && pickFuel.slipPhoto) photo = pickFuel.slipPhoto.trim();
        }
        if (pickBorder) {
            if (!vendorName && pickBorder.borderName) vendorName = pickBorder.borderName.trim();
            if (!photo && pickBorder.receiptPhoto) photo = pickBorder.receiptPhoto.trim();
        }
        if (pickParking) {
            if (!vendorName && pickParking.location && pickParking.location !== 'Not Specified') {
                vendorName = pickParking.location.trim();
            }
            if (!photo && pickParking.receiptPhoto) photo = pickParking.receiptPhoto.trim();
        }
        if (pickVendorPay) {
            if (!vendorName && pickVendorPay.vendorName) vendorName = pickVendorPay.vendorName.trim();
            if (!photo && pickVendorPay.receiptPhoto) photo = pickVendorPay.receiptPhoto.trim();
        }
        if (pickFastag) {
            if (!photo && pickFastag.receiptPhoto) photo = pickFastag.receiptPhoto.trim();
        }
        if (pickExpense) {
            if (!photo) {
                photo = (
                    pickExpense.slipPhoto ||
                    pickExpense.receiptPhoto ||
                    pickExpense.fuel?.slipPhoto ||
                    (Array.isArray(pickExpense.parking) ? pickExpense.parking.find((p) => p?.slipPhoto)?.slipPhoto : '') ||
                    ''
                ).trim();
            }
            if (!vendorName && (pickExpense.vendorName || pickExpense.stationName || pickExpense.location)) {
                vendorName = String(pickExpense.vendorName || pickExpense.stationName || pickExpense.location).trim();
            }
        }
        if (pickAdvance && !vendorName && pickAdvance.driverName) {
            vendorName = pickAdvance.driverName.trim();
        }
        if (pickLedger && tx.type === 'OUT' && !vendorName && pickLedger.client) {
            vendorName = (pickLedger.client.agencyName || pickLedger.client.name || '').trim();
        }

        // Legacy fallback from description when vendorName is still absent
        if (!vendorName && tx.description) {
            const settleMatch = tx.description.match(/Maintenance Settlement\s*\(([^)]+)\)/i);
            if (settleMatch && settleMatch[1] && settleMatch[1].trim().toLowerCase() !== 'vendor') {
                vendorName = settleMatch[1].trim();
            }
            if (!vendorName) {
                const vpMatch = tx.description.match(/Vendor Payment\s*-\s*([^:(]+)/i);
                if (vpMatch && vpMatch[1]) vendorName = vpMatch[1].trim();
            }
        }

        tx.vendorName = vendorName;
        if (photo) {
            tx[photoField] = photo;
            tx[fallbackPhotoField] = photo;
        }
        return tx;
    });
};

/**
 * Finds source document IDs matching a vendor/garage/pump/border/parking search regex
 * so Bank Book and Cash Book search also matches historical transactions.
 */
const findMatchingSourceIdsForSearch = async (companyId, searchRegex) => {
    if (!companyId || !searchRegex) return [];
    const compFilter = mongoose.Types.ObjectId.isValid(companyId)
        ? { company: new mongoose.Types.ObjectId(companyId) }
        : { company: companyId };

    const [maint, fuel, border, parking, vendorPay] = await Promise.all([
        Maintenance.find({ ...compFilter, garageName: searchRegex }).select('_id').lean(),
        Fuel.find({ ...compFilter, stationName: searchRegex }).select('_id').lean(),
        BorderTax.find({ ...compFilter, borderName: searchRegex }).select('_id').lean(),
        Parking.find({ ...compFilter, location: searchRegex }).select('_id').lean(),
        VendorPayment.find({ ...compFilter, vendorName: searchRegex }).select('_id').lean()
    ]);

    return [
        ...maint.map((d) => d._id),
        ...fuel.map((d) => d._id),
        ...border.map((d) => d._id),
        ...parking.map((d) => d._id),
        ...vendorPay.map((d) => d._id)
    ];
};

module.exports = {
    enrichTransactionsWithSources,
    findMatchingSourceIdsForSearch
};
