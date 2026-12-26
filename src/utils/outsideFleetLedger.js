const OutsideVendor = require('../models/OutsideVendor');
const Vehicle = require('../models/Vehicle');
const VendorPayment = require('../models/VendorPayment');
const VendorBill = require('../models/VendorBill');
const VendorBillAllocation = require('../models/VendorBillAllocation');
const OutsideEventCategory = require('../models/OutsideEventCategory');
const Event = require('../models/Event');

// Short-lived per-company workspace & backfill caches (immediately invalidated on mutation)
const WORKSPACE_CACHE = new Map();
const WORKSPACE_TTL_MS = 20 * 1000;
const VENDOR_SYNC_CACHE = new Map();
const VENDOR_SYNC_TTL_MS = 5 * 60 * 1000;

const clearOutsideWorkspaceCache = (companyId = null, options = {}) => {
    if (companyId) {
        const key = String(companyId);
        WORKSPACE_CACHE.delete(key);
        if (options.resyncVendors) VENDOR_SYNC_CACHE.delete(key);
    } else {
        WORKSPACE_CACHE.clear();
        if (options.resyncVendors) VENDOR_SYNC_CACHE.clear();
    }
};

const cents = (val) => Math.round((Number(val) || 0) * 100);
const rupees = (paise) => Math.round(Number(paise) || 0) / 100;
const normNameKey = (str) => String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
const normSymbol = (str) => String(str || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const normPlate = (str) => String(str || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

const istFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});

const toISTDateStr = (val) => {
    if (!val) return '';
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
        return val.trim();
    }
    const d = val instanceof Date ? val : new Date(val);
    if (isNaN(d.getTime())) return '';
    return istFormatter.format(d);
};

const getDutyDateStr = (v) => {
    const parts = String(v?.carNumber || '').split('#');
    if (parts[1] && /^\d{4}-\d{2}-\d{2}$/.test(parts[1])) {
        return parts[1];
    }
    return toISTDateStr(v?.createdAt);
};

const resolveDutySide = (v) => ((v?.transactionType || 'Buy') === 'Buy' ? 'buy' : 'sell');

const resolveDutyAmountPaise = (v) => {
    if (!v) return 0;
    const isBuy = resolveDutySide(v) === 'buy';
    if (isBuy) {
        const val = Number(v.buyAmount) > 0 ? Number(v.buyAmount) : (Number(v.dutyAmount) || 0);
        return cents(val);
    }
    const val = Number(v.sellAmount) > 0 ? Number(v.sellAmount) : (Number(v.dutyAmount) || 0);
    return cents(val);
};

const isValidOutsideVehicle = (v, fleetNormSet) => {
    if (!v || !v.isOutsideCar) return false;
    const rawPlate = String(v.carNumber?.split('#')[0] || '').trim();
    const cleanNorm = normPlate(rawPlate);
    if (fleetNormSet.has(cleanNorm) && v.transactionType !== 'Sell') return false;
    const isDummyPlate = !cleanNorm || cleanNorm === 'OUTSIDECAR';
    const isZeroAmt = Number(v.buyAmount || 0) === 0 && Number(v.dutyAmount || 0) === 0 && Number(v.sellAmount || 0) === 0;
    if (isDummyPlate && isZeroAmt) return false;
    return true;
};

const validateAndNormalizeRateCard = (rawCard) => {
    if (!rawCard || typeof rawCard !== 'object') return { cars: [], rows: [] };
    const card = JSON.parse(JSON.stringify(rawCard));
    card.cars = Array.isArray(card.cars) ? card.cars.map((c) => String(c || '').trim()) : [];
    card.rows = Array.isArray(card.rows) ? card.rows : [];

    for (const r of card.rows) {
        r.name = String(r.name || '').trim();
        r.mode = r.mode === 'hourly' || Number(r.hours) > 0 ? 'hourly' : 'fixed';
        r.prices = Array.isArray(r.prices) ? r.prices.map((p) => (p === null || p === undefined ? '' : String(p).trim())) : [];
        if (r.mode === 'fixed') {
            r.hours = '';
            r.km = '';
        } else if (!(Number(r.hours) > 0)) {
            throw new Error(`Enter included hours for ${r.name || 'the hourly package'}.`);
        } else {
            r.hours = String(r.hours).trim();
            r.km = r.km !== undefined && r.km !== null ? String(r.km).trim() : '';
        }
    }

    card.rows = card.rows.filter(
        (r) => r.name || r.hours || r.km || r.prices.some((p) => String(p || '').trim() !== '')
    );

    for (let j = card.cars.length - 1; j >= 0; j--) {
        if (!card.cars[j] && !card.rows.some((r) => String(r.prices[j] || '').trim() !== '')) {
            card.cars.splice(j, 1);
            card.rows.forEach((r) => r.prices.splice(j, 1));
        }
    }

    const rowNames = card.rows.map((r) => r.name);
    for (const list of [card.cars, rowNames]) {
        if (list.some((x) => !normSymbol(x)) || new Set(list.map(normSymbol)).size !== list.length) {
            throw new Error('Use distinct names for each vehicle column and tour row.');
        }
    }
    if (card.rows.length > 0 && card.cars.length === 0) {
        throw new Error('Add a vehicle category to your rate card.');
    }

    // Pad price arrays cleanly
    card.rows.forEach((r) => {
        while (r.prices.length < card.cars.length) r.prices.push('');
        r.prices = r.prices.slice(0, card.cars.length);
    });

    return card;
};

async function getNextVendorCode(companyId, type = 'regular') {
    if (type === 'casual') return 'C-001';
    const existingCount = await OutsideVendor.countDocuments({ company: companyId, type: { $ne: 'casual' } });
    return `V-${String(existingCount + 1).padStart(3, '0')}`;
}

async function ensureVendorByName(companyId, rawName, options = {}) {
    const trimmed = String(rawName || '').trim() || 'Unknown Vendor';
    const nKey = normNameKey(trimmed);
    let vendor = await OutsideVendor.findOne({ company: companyId, normalizedName: nKey });
    if (!vendor) {
        const type = options.type || (nKey === 'casual hire account' ? 'casual' : 'regular');
        const code = options.code || (await getNextVendorCode(companyId, type));
        try {
            vendor = await OutsideVendor.create({
                company: companyId,
                code,
                name: trimmed,
                normalizedName: nKey,
                type,
                createdBy: options.userId || undefined
            });
        } catch (dupErr) {
            if (dupErr.code === 11000) {
                vendor = await OutsideVendor.findOne({ company: companyId, normalizedName: nKey });
            } else {
                throw dupErr;
            }
        }
    }
    return vendor;
}

/**
 * Idempotently ensures every historical outside-car duty & vendor payment has
 * a corresponding OutsideVendor profile and clean defaults, WITHOUT altering amounts or dates.
 */
async function ensureVendorsSynced(companyId, force = false) {
    const cacheKey = String(companyId);
    const lastSynced = VENDOR_SYNC_CACHE.get(cacheKey);
    if (!force && lastSynced && (Date.now() - lastSynced < VENDOR_SYNC_TTL_MS)) {
        return;
    }

    const [hasUnlinkedVeh, hasUnlinkedPay, hasMissingPayVoucher, hasMissingSellVoucher] = await Promise.all([
        Vehicle.exists({ company: companyId, isOutsideCar: true, vendorRef: null, vehicleSource: { $ne: 'Fleet' } }),
        VendorPayment.exists({ company: companyId, vendorRef: null }),
        VendorPayment.exists({ company: companyId, voucherNumber: { $in: ['', null] } }),
        Vehicle.exists({ company: companyId, isOutsideCar: true, transactionType: 'Sell', sellVoucherNumber: { $in: ['', null] } })
    ]);

    const needsSync = Boolean(hasUnlinkedVeh || hasUnlinkedPay || hasMissingPayVoucher || hasMissingSellVoucher);

    if (!needsSync) {
        VENDOR_SYNC_CACHE.set(cacheKey, Date.now());
        return;
    }

    const [fleetVehs, outsideVehs, payments, existingVendors, events] = await Promise.all([
        Vehicle.find({ company: companyId, isOutsideCar: { $ne: true } }).select('carNumber').lean(),
        Vehicle.find({ company: companyId, isOutsideCar: true }).sort({ createdAt: 1 }).lean(),
        VendorPayment.find({ company: companyId }).sort({ date: 1, createdAt: 1 }).lean(),
        OutsideVendor.find({ company: companyId }).lean(),
        Event.find({ company: companyId }).select('name').lean()
    ]);

    const fleetNormSet = new Set(fleetVehs.map((f) => normPlate(f.carNumber)).filter(Boolean));
    const eventNameMap = new Map(events.map((ev) => [String(ev._id), ev.name]));
    const vendorMap = new Map(existingVendors.map((v) => [v.normalizedName, v]));
    let regCounter = existingVendors.filter((v) => v.type !== 'casual').length;

    const getOrCreateVendorDoc = async (rawOwner) => {
        const display = String(rawOwner || '').trim() || 'Unknown Vendor';
        const key = normNameKey(display);
        if (vendorMap.has(key)) return vendorMap.get(key);
        const isCasual = key === 'casual hire account';
        if (!isCasual) regCounter += 1;
        const doc = await ensureVendorByName(companyId, display, {
            type: isCasual ? 'casual' : 'regular',
            code: isCasual ? 'C-001' : `V-${String(regCounter).padStart(3, '0')}`
        });
        vendorMap.set(key, doc.toObject ? doc.toObject() : doc);
        return vendorMap.get(key);
    };

    const vehBulk = [];
    const rememberedCarAdds = new Map(); // vendorIdStr -> Map(normPlate -> {plate, model, driver, mobile})
    const dirtyRememberedVendors = new Set();
    let sellSeq = outsideVehs.filter((v) => v.sellVoucherNumber).length;

    for (const v of outsideVehs) {
        if (!isValidOutsideVehicle(v, fleetNormSet)) continue;
        const ownerDisplay = String(v.ownerName || '').trim() || 'Unknown Vendor';
        const vendor = await getOrCreateVendorDoc(ownerDisplay);
        const updateSet = {};
        if (!v.vendorRef || String(v.vendorRef) !== String(vendor._id)) {
            updateSet.vendorRef = vendor._id;
        }
        if (!v.category) {
            updateSet.category = (v.eventId && eventNameMap.get(String(v.eventId))) || 'Regular supply';
        }
        if (v.transactionType === 'Sell' && !v.sellVoucherNumber) {
            sellSeq += 1;
            updateSet.sellVoucherNumber = `SELL-${String(sellSeq).padStart(4, '0')}`;
        }
        if (Object.keys(updateSet).length > 0) {
            vehBulk.push({ updateOne: { filter: { _id: v._id }, update: { $set: updateSet } } });
        }

        const rawPlate = String(v.carNumber?.split('#')[0] || '').trim().toUpperCase();
        const np = normPlate(rawPlate);
        if (np && np !== 'OUTSIDECAR' && !fleetNormSet.has(np) && vendor.type !== 'casual') {
            const vidStr = String(vendor._id);
            if (!rememberedCarAdds.has(vidStr)) {
                const initMap = new Map((vendor.rememberedCars || []).map((c) => [normPlate(c.plate), c]));
                rememberedCarAdds.set(vidStr, initMap);
            }
            const cMap = rememberedCarAdds.get(vidStr);
            if (!cMap.has(np)) {
                dirtyRememberedVendors.add(vidStr);
                cMap.set(np, {
                    plate: rawPlate,
                    model: String(v.model || '').trim(),
                    driver: String(v.driverName || '').trim(),
                    mobile: String(v.driverMobile || '').trim()
                });
            }
        }
    }

    const vendorCarBulk = Array.from(dirtyRememberedVendors).map((vidStr) => ({
        updateOne: {
            filter: { _id: vidStr },
            update: { $set: { rememberedCars: Array.from(rememberedCarAdds.get(vidStr).values()) } }
        }
    }));

    const payBulk = [];
    let paySeq = payments.filter((p) => p.voucherNumber).length;
    for (const p of payments) {
        const vendor = await getOrCreateVendorDoc(p.vendorName);
        const updateSet = {};
        if (!p.vendorRef || String(p.vendorRef) !== String(vendor._id)) {
            updateSet.vendorRef = vendor._id;
        }
        if (!p.kind) {
            updateSet.kind = p.paymentType === 'Received' ? 'receipt' : 'payment';
        }
        if (!p.voucherNumber) {
            paySeq += 1;
            const k = p.kind || (p.paymentType === 'Received' ? 'receipt' : 'payment');
            const prefix = k === 'receipt' ? 'REC-' : k === 'advance' ? 'ADV-' : 'PAY-';
            updateSet.voucherNumber = `${prefix}${String(paySeq).padStart(4, '0')}`;
        }
        if (Object.keys(updateSet).length > 0) {
            payBulk.push({ updateOne: { filter: { _id: p._id }, update: { $set: updateSet } } });
        }
    }
    if (vehBulk.length > 0 || vendorCarBulk.length > 0 || payBulk.length > 0) {
        await Promise.all([
            vehBulk.length > 0 ? Vehicle.bulkWrite(vehBulk) : Promise.resolve(),
            vendorCarBulk.length > 0 ? OutsideVendor.bulkWrite(vendorCarBulk) : Promise.resolve(),
            payBulk.length > 0 ? VendorPayment.bulkWrite(payBulk) : Promise.resolve()
        ]);
    }
    VENDOR_SYNC_CACHE.set(cacheKey, Date.now());
}

async function getNextPaymentVoucherNumber(companyId, kind = 'payment') {
    const prefix = kind === 'sell' ? 'SELL-' : kind === 'receipt' ? 'REC-' : kind === 'advance' ? 'ADV-' : 'PAY-';
    if (kind === 'sell') {
        const count = await Vehicle.countDocuments({ company: companyId, isOutsideCar: true, transactionType: 'Sell' });
        return `${prefix}${String(count + 1).padStart(4, '0')}`;
    }
    const count = await VendorPayment.countDocuments({ company: companyId });
    return `${prefix}${String(count + 1).padStart(4, '0')}`;
}

/**
 * Loads normalized Outside Fleet accounting entities with integer-paise precision.
 * Unbilled Buy duties are kept live in the ledger until replaced by a Final Vendor Bill,
 * preserving 100% of historical balances with zero double counting.
 */
async function loadNormalizedWorkspace(companyId, options = {}) {
    const cacheKey = String(companyId);
    const cached = !options.bypassCache ? WORKSPACE_CACHE.get(cacheKey) : null;
    if (cached && (Date.now() - cached.time < WORKSPACE_TTL_MS)) {
        return cached.data;
    }

    await ensureVendorsSynced(companyId);

    const [vendors, fleetVehs, outsideVehs, payments, bills, allocations, sharedCats, crmEvents] = await Promise.all([
        OutsideVendor.find({ company: companyId })
            .select('code name normalizedName type mobile contact city address gstin openingBalance rateCard rememberedCars categories isActive')
            .sort({ name: 1 })
            .lean(),
        Vehicle.find({ company: companyId, isOutsideCar: { $ne: true } }).select('carNumber model status').lean(),
        Vehicle.find({ company: companyId, isOutsideCar: true })
            .select('isOutsideCar carNumber model ownerName vendorRef vehicleSource transactionType buyAmount sellAmount dutyAmount revenue cardRate carTypeName tourType billRef bookingRef drsRef remarks sellVoucherNumber eventId category driverName driverMobile dutyType dropLocation workBasis property provider createdAt')
            .sort({ createdAt: -1 })
            .lean(),
        VendorPayment.find({ company: companyId })
            .select('vendorRef vendorName voucherNumber kind paymentType amount paymentMode bankAccount paidBy referenceNumber notes receiptPhoto date createdAt')
            .sort({ date: -1, createdAt: -1 })
            .lean(),
        VendorBill.find({ company: companyId })
            .select('vendorRef vendorName payeeName number date serviceMonth serviceRange dutyIds categories baseAmount adjustmentAmount adjustmentReason grossAmount faceAmount offsetAtBill held note attachment createdAt')
            .sort({ date: -1, createdAt: -1 })
            .lean(),
        VendorBillAllocation.find({ company: companyId })
            .select('vendorRef voucherKind voucherId targetKind targetId amount date')
            .lean(),
        OutsideEventCategory.find({ company: companyId }).select('name closed').sort({ name: 1 }).lean(),
        Event.find({ company: companyId }).select('name status date client').sort({ date: -1 }).lean()
    ]);

    const fleetNormSet = new Set(fleetVehs.map((f) => normPlate(f.carNumber)).filter(Boolean));
    const eventMap = new Map(crmEvents.map((ev) => [String(ev._id), ev]));
    const vendorById = new Map(vendors.map((v) => [String(v._id), v]));
    const vendorByNorm = new Map(vendors.map((v) => [v.normalizedName, v]));

    const duties = [];
    const sellVouchers = [];

    for (const v of outsideVehs) {
        if (!isValidOutsideVehicle(v, fleetNormSet)) continue;

        const rawOwnerNorm = v.ownerName ? normNameKey(v.ownerName) : '';
        let vendorDoc =
            (rawOwnerNorm && vendorByNorm.get(rawOwnerNorm)) ||
            (v.vendorRef && vendorById.get(String(v.vendorRef))) ||
            vendorByNorm.get('unknown vendor');
        if (!vendorDoc && rawOwnerNorm) {
            const created = await ensureVendorByName(companyId, v.ownerName.trim());
            vendorDoc = created.toObject ? created.toObject() : created;
            vendorById.set(String(vendorDoc._id), vendorDoc);
            vendorByNorm.set(vendorDoc.normalizedName, vendorDoc);
        }
        if (!vendorDoc) continue;

        const side = resolveDutySide(v);
        const amountCents = resolveDutyAmountPaise(v);
        const dateStr = getDutyDateStr(v);
        const evDoc = v.eventId ? eventMap.get(String(v.eventId)) : null;
        const category = (evDoc?.name || v.category || 'Regular supply').trim();
        const plate = String(v.carNumber?.split('#')[0] || '').trim().toUpperCase();

        const dto = {
            id: String(v._id),
            vendorId: String(vendorDoc._id),
            vendorName: vendorDoc.name,
            vendorType: vendorDoc.type,
            date: dateStr,
            client: String(v.property || '').trim() || 'Direct Client',
            plate,
            model: String(v.model || '').trim(),
            driver: String(v.driverName || '').trim(),
            mobile: String(v.driverMobile || '').trim(),
            service: String(v.dutyType || '').trim(),
            dropLocation: String(v.dropLocation || '').trim(),
            workBasis: v.workBasis || 'Fix Basis',
            category,
            eventId: v.eventId ? String(v.eventId) : null,
            provider: String(v.provider || '').trim(),
            side,
            legacyTransactionType: v.transactionType || 'Buy',
            amountCents,
            revenueCents: v.revenue !== null && v.revenue !== undefined ? cents(v.revenue) : null,
            cardRateCents: v.cardRate !== null && v.cardRate !== undefined ? cents(v.cardRate) : null,
            carTypeName: String(v.carTypeName || '').trim(),
            tourType: String(v.tourType || '').trim(),
            billId: v.billRef ? String(v.billRef) : null,
            bookingRef: v.bookingRef ? String(v.bookingRef) : null,
            drsRef: v.drsRef ? String(v.drsRef) : null,
            remarks: String(v.remarks || '').trim(),
            createdAt: v.createdAt
        };
        duties.push(dto);

        if (side === 'sell' && amountCents > 0) {
            sellVouchers.push({
                id: String(v._id),
                number: v.sellVoucherNumber || `SELL-${String(v._id).slice(-5).toUpperCase()}`,
                vendorId: String(vendorDoc._id),
                vendorName: vendorDoc.name,
                date: dateStr,
                kind: 'sell',
                amountCents,
                method: v.transactionType === 'Duty' ? 'Non-cash · event duty' : 'Non-cash · sell car',
                paymentMode: 'Sell Adjustment',
                bankAccount: null,
                paidBy: 'Company',
                ref: plate,
                note: `${dto.client} · ${category}`,
                dutyId: String(v._id),
                editable: false
            });
        }
    }

    const paymentVouchers = [];
    for (const p of payments) {
        const vendorDoc =
            (p.vendorRef && vendorById.get(String(p.vendorRef))) ||
            vendorByNorm.get(normNameKey(p.vendorName || 'Unknown Vendor'));
        if (!vendorDoc) continue;
        const kind = p.kind || (p.paymentType === 'Received' ? 'receipt' : 'payment');
        paymentVouchers.push({
            id: String(p._id),
            number: p.voucherNumber || `PAY-${String(p._id).slice(-5).toUpperCase()}`,
            vendorId: String(vendorDoc._id),
            vendorName: vendorDoc.name,
            date: toISTDateStr(p.date || p.createdAt),
            kind,
            paymentType: p.paymentType,
            amountCents: cents(p.amount),
            method: p.paymentMode === 'Bank Transfer' ? 'Bank transfer' : (p.paymentMode || 'Cash'),
            paymentMode: p.paymentMode || 'Cash',
            bankAccountId: p.bankAccount ? String(p.bankAccount) : '',
            paidBy: p.paidBy || 'Company',
            ref: p.referenceNumber || '',
            note: p.notes || '',
            receiptPhoto: p.receiptPhoto || '',
            dutyId: null,
            editable: true
        });
    }

    const mappedBills = bills.map((b) => ({
        id: String(b._id),
        vendorId: String(b.vendorRef),
        vendorName: b.vendorName,
        payeeName: b.payeeName || '',
        number: b.number,
        date: b.date,
        serviceMonth: b.serviceMonth || b.date.slice(0, 7),
        serviceRange: b.serviceRange || '',
        dutyIds: (b.dutyIds || []).map((id) => String(id)),
        categories: b.categories || [],
        baseCents: cents(b.baseAmount),
        deltaCents: cents(b.adjustmentAmount),
        reason: b.adjustmentReason || '',
        grossCents: cents(b.grossAmount),
        faceCents: cents(b.faceAmount),
        offsetAtBillCents: cents(b.offsetAtBill),
        held: Boolean(b.held),
        note: b.note || '',
        attachment: b.attachment?.url ? b.attachment : null,
        createdAt: b.createdAt
    }));

    const mappedAllocations = allocations.map((a) => ({
        id: String(a._id),
        vendorId: String(a.vendorRef),
        voucherKind: a.voucherKind,
        voucherId: String(a.voucherId),
        targetKind: a.targetKind,
        invoiceId: String(a.targetId),
        amountCents: cents(a.amount),
        date: a.date
    }));

    const mappedVendors = vendors.map((v) => ({
        id: String(v._id),
        code: v.code,
        name: v.name,
        type: v.type,
        mobile: v.mobile || '',
        contact: v.contact || '',
        city: v.city || '',
        address: v.address || '',
        gstin: v.gstin || '',
        opening: {
            amountCents: cents(v.openingBalance?.amount || 0),
            side: v.openingBalance?.side || 'cr',
            date: v.openingBalance?.date || ''
        },
        card: {
            cars: v.rateCard?.cars || [],
            rows: v.rateCard?.rows || []
        },
        rememberedCars: (v.rememberedCars || []).map((c) => ({
            id: String(c._id || normPlate(c.plate)),
            plate: c.plate,
            model: c.model || '',
            driver: c.driver || '',
            mobile: c.mobile || ''
        })),
        categories: v.categories || ['Regular supply'],
        isActive: v.isActive !== false
    }));

    const mappedSharedEvents = [
        ...sharedCats.map((ev) => ({
            id: String(ev._id),
            name: ev.name,
            closed: Boolean(ev.closed),
            source: 'outside'
        })),
        ...crmEvents.map((ev) => ({
            id: `crm_${ev._id}`,
            crmEventId: String(ev._id),
            name: String(ev.name || '').trim(),
            closed: ['Closed', 'Lost', 'Cancelled'].includes(ev.status),
            source: 'crm'
        }))
    ];

    const result = {
        vendors: mappedVendors,
        duties,
        invoices: mappedBills,
        vouchers: [...paymentVouchers, ...sellVouchers].sort((a, b) => b.date.localeCompare(a.date)),
        allocations: mappedAllocations,
        sharedEvents: mappedSharedEvents,
        companyFleet: fleetVehs.map((f) => ({
            id: String(f._id),
            plate: String(f.carNumber || '').trim().toUpperCase(),
            model: f.model || ''
        }))
    };

    WORKSPACE_CACHE.set(cacheKey, { data: result, time: Date.now() });
    return result;
}

/**
 * Server-side integer-paise calculation of available free credit on a debit voucher
 * and remaining due on a VendorBill or Cr Opening balance.
 */
async function getInvoiceRemainingPaise(companyId, vendorId, targetKind, targetId) {
    let totalCents = 0;
    let targetDate = '';
    let held = false;
    if (targetKind === 'opening_cr') {
        const v = await OutsideVendor.findOne({ _id: targetId, company: companyId }).lean();
        if (!v || v.openingBalance?.side !== 'cr' || !(Number(v.openingBalance?.amount) > 0)) return null;
        totalCents = cents(v.openingBalance.amount);
        targetDate = v.openingBalance.date || '';
    } else {
        const bill = await VendorBill.findOne({ _id: targetId, company: companyId, vendorRef: vendorId }).lean();
        if (!bill) return null;
        totalCents = cents(bill.grossAmount);
        targetDate = bill.date;
        held = Boolean(bill.held);
    }

    const allocs = await VendorBillAllocation.find({ company: companyId, targetId }).lean();
    const allocatedCents = allocs.reduce((sum, a) => sum + cents(a.amount), 0);
    return {
        totalCents,
        dueCents: Math.max(0, totalCents - allocatedCents),
        date: targetDate,
        held
    };
}

async function getVoucherFreePaise(companyId, vendorId, voucherKind, voucherId) {
    let amountCents = 0;
    let voucherDate = '';

    if (voucherKind === 'sell') {
        const veh = await Vehicle.findOne({ _id: voucherId, company: companyId, isOutsideCar: true }).lean();
        if (!veh || resolveDutySide(veh) !== 'sell') return null;
        amountCents = resolveDutyAmountPaise(veh);
        voucherDate = getDutyDateStr(veh);
    } else if (voucherKind === 'opening_dr') {
        const v = await OutsideVendor.findOne({ _id: voucherId, company: companyId }).lean();
        if (!v || v.openingBalance?.side !== 'dr' || !(Number(v.openingBalance?.amount) > 0)) return null;
        amountCents = cents(v.openingBalance.amount);
        voucherDate = v.openingBalance.date || '';
    } else {
        const pay = await VendorPayment.findOne({ _id: voucherId, company: companyId, vendorRef: vendorId }).lean();
        if (!pay || pay.paymentType === 'Received' || pay.kind === 'receipt') return null;
        amountCents = cents(pay.amount);
        voucherDate = toISTDateStr(pay.date || pay.createdAt);
    }

    const allocs = await VendorBillAllocation.find({ company: companyId, voucherId }).lean();
    const usedCents = allocs.reduce((sum, a) => sum + cents(a.amount), 0);
    return {
        amountCents,
        freeCents: Math.max(0, amountCents - usedCents),
        date: voucherDate
    };
}

module.exports = {
    cents,
    rupees,
    normNameKey,
    normSymbol,
    normPlate,
    toISTDateStr,
    getDutyDateStr,
    resolveDutySide,
    resolveDutyAmountPaise,
    isValidOutsideVehicle,
    validateAndNormalizeRateCard,
    ensureVendorByName,
    ensureVendorsSynced,
    clearOutsideWorkspaceCache,
    getNextPaymentVoucherNumber,
    loadNormalizedWorkspace,
    getInvoiceRemainingPaise,
    getVoucherFreePaise
};
