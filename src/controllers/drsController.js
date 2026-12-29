const DRSDuty = require('../models/DRSDuty');
const Booking = require('../models/Booking');
const Client = require('../models/Client');
const User = require('../models/User');
const Vehicle = require('../models/Vehicle');
const mongoose = require('mongoose');
const LedgerEntry = require('../models/LedgerEntry');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const CashTransaction = require('../models/CashTransaction');
const Company = require('../models/Company');
const { removeFinancialTransaction } = require('../services/transactionSyncService');
const { getNextClientCode } = require('../models/Sequence');
const asyncHandler = require('express-async-handler');
const Lead = require('../models/Lead');
const Event = require('../models/Event');
const { applyGuestFuelFloor } = require('../utils/guestFuel');

const parseBackendTimeMins = (timeStr) => {
    if (!timeStr) return 99999;
    const s = String(timeStr).trim().toUpperCase();
    if (!s) return 99999;
    if (s === 'APG') return 99000;
    if (s === 'TBA' || s === 'TBD' || s === 'N/A' || s === 'ON DUTY') return 99900;
    const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(AM|PM)?(?:\s*(?:HRS?|HR|H))?(?:\s|$)/i);
    if (m) {
        let h = parseInt(m[1], 10);
        const hasMins = m[2] !== undefined;
        const min = hasMins ? parseInt(m[2], 10) : 0;
        const mer = m[3] ? m[3].toUpperCase() : null;
        if (!Number.isNaN(h) && !Number.isNaN(min) && min >= 0 && min < 60 && h >= 0 && h <= 24) {
            if (mer === 'AM' && h === 12) h = 0;
            else if (mer === 'PM' && h >= 1 && h < 12) h += 12;
            else if (!mer && !hasMins && h >= 1 && h <= 6) h += 12;
            if (h === 24 && min === 0) return 1440;
            if (h >= 0 && h < 24) return h * 60 + min;
        }
    }
    return 80000;
};

/** Sorts DRS duties chronologically by date and 24-hour time (12:00 AM -> 12:00 PM -> 11:59 PM -> APG/TBA). */
const sortDutiesChronologically = (list) => {
    list.sort((a, b) => {
        const dA = a.date ? new Date(a.date).getTime() : 0;
        const dB = b.date ? new Date(b.date).getTime() : 0;
        if (dA !== dB) return dA - dB;
        const tDiff = parseBackendTimeMins(a.time) - parseBackendTimeMins(b.time);
        if (tDiff !== 0) return tDiff;
        return (Number(a.carIndex) || 1) - (Number(b.carIndex) || 1);
    });
    return list;
};

// @desc    Get DRS duties for a company by date, view, or date range
// @route   GET /api/drs/:companyId
// @access  Private/AdminOrExecutive
const getDRSDuties = asyncHandler(async (req, res) => {
    const { date, from, to, startDate, endDate, view, search, slim, includeSlipPhotos } = req.query;
    const effectiveFrom = from || startDate;
    const effectiveTo = to || endDate;
    const isSlim = slim === 'true' || slim === '1';
    const wantSlipPhotos = includeSlipPhotos === 'true' || includeSlipPhotos === '1';
    let query = { company: req.params.companyId };

    if (view === 'today-tomorrow') {
        const { DateTime } = require('luxon');
        const nowIST = DateTime.now().setZone('Asia/Kolkata');
        const startToday = nowIST.startOf('day').minus({ hours: 6 }).toJSDate();
        const endTomorrow = nowIST.plus({ days: 1 }).endOf('day').toJSDate();
        query.date = {
            $gte: startToday,
            $lte: endTomorrow
        };
    } else if (view === 'upcoming') {
        const { DateTime } = require('luxon');
        const startToday = DateTime.now().setZone('Asia/Kolkata').startOf('day').minus({ hours: 6 }).toJSDate();
        query.date = { $gte: startToday };
    } else if (view === 'all') {
        // No date restriction
    } else if (effectiveFrom && effectiveTo) {
        const { DateTime } = require('luxon');
        const fromStr = typeof effectiveFrom === 'string' ? effectiveFrom.split('T')[0] : new Date(effectiveFrom).toISOString().split('T')[0];
        const toStr = typeof effectiveTo === 'string' ? effectiveTo.split('T')[0] : new Date(effectiveTo).toISOString().split('T')[0];
        const startDT = DateTime.fromISO(fromStr, { zone: 'Asia/Kolkata' }).startOf('day').minus({ hours: 6 }).toJSDate();
        const endDT = DateTime.fromISO(toStr, { zone: 'Asia/Kolkata' }).endOf('day').toJSDate();
        query.date = {
            $gte: startDT,
            $lte: endDT
        };
    } else if (date && date !== 'all') {
        const { DateTime } = require('luxon');
        const dateStr = typeof date === 'string' ? date.split('T')[0] : new Date(date).toISOString().split('T')[0];
        const dayDT = DateTime.fromISO(dateStr, { zone: 'Asia/Kolkata' });
        const fetchStart = dayDT.startOf('day').minus({ hours: 6 }).toJSDate();
        const fetchEnd = dayDT.endOf('day').toJSDate();

        query.date = {
            $gte: fetchStart,
            $lte: fetchEnd
        };
    }

    if (search) {
        query.$or = [
            { clientName: { $regex: search, $options: 'i' } },
            { mobileNumber: { $regex: search, $options: 'i' } },
            { hotel: { $regex: search, $options: 'i' } },
            { duty: { $regex: search, $options: 'i' } },
            { bookingId: { $regex: search, $options: 'i' } },
            { carType: { $regex: search, $options: 'i' } },
            { customCarNumber: { $regex: search, $options: 'i' } },
            { customDriverName: { $regex: search, $options: 'i' } },
            { itinerary: { $regex: search, $options: 'i' } }
        ];
    }

    let drsQuery = DRSDuty.find(query)
        .populate('driver', 'name mobile')
        .populate('vehicle', 'carNumber model type brand ownerName isOutsideCar buyAmount')
        .populate('leadId', 'clientName leadId status totalAmount')
        .populate('bookingRef', isSlim
            ? 'bookingId clientCode clientName totalAmount advancePaid guestFuelFilled guestFuelAmount balanceDue bookingStatus paymentStatus travelStartDate travelEndDate vehicleType'
            : 'bookingId clientCode clientName totalAmount advancePaid guestFuelFilled guestFuelAmount balanceDue bookingStatus paymentStatus travelStartDate travelEndDate vehicleType client');

    if (isSlim && !wantSlipPhotos) {
        drsQuery = drsQuery.select('-dutySlip.startKmPhoto -dutySlip.endKmPhoto -dutySlip.guestSignature -dutySlip.photos -dutySlip.signature -__v');
    }

    const duties = await drsQuery
        .sort({ date: 1, time: 1 })
        .lean();

    // Fetch minimal booking itinerary only for outside duties genuinely missing vendor info
    const missingVendorBookingIds = [];
    const seenMissingBkg = new Set();
    for (const d of duties) {
        if (d.vehicle && !d.vehicle.isOutsideCar) continue;
        if (!d.isOutsideCar && (!d.customCarNumber || d.customCarNumber !== 'OUTSIDE-CAR') && !d.vehicle) continue;
        if (!d.vendorName && !d.ownerName && !d.vehicle?.ownerName && d.bookingRef?._id) {
            const bid = String(d.bookingRef._id);
            if (!seenMissingBkg.has(bid)) {
                seenMissingBkg.add(bid);
                missingVendorBookingIds.push(d.bookingRef._id);
            }
        }
    }

    const itineraryByBookingId = new Map();
    if (missingVendorBookingIds.length > 0) {
        const bkgsWithItin = await Booking.find({ _id: { $in: missingVendorBookingIds } })
            .select('itinerary.dayNo itinerary.date itinerary.ownerName itinerary.vendorName itinerary.buyAmount')
            .lean();
        bkgsWithItin.forEach(b => {
            itineraryByBookingId.set(String(b._id), b.itinerary || []);
        });
    }

    // Enrich missing vendorName / ownerName from linked booking itinerary or vehicle
    for (const d of duties) {
        // Company fleet vehicle safety check: Never treat company cars as outside vehicles
        if (d.vehicle && !d.vehicle.isOutsideCar) {
            d.isOutsideCar = false;
            d.vendorName = '';
            d.ownerName = '';
            d.vendorPayout = 0;
            continue;
        }

        if (!d.vendorName && !d.ownerName) {
            if (d.vehicle?.ownerName) {
                d.vendorName = d.vehicle.ownerName;
                d.ownerName = d.vehicle.ownerName;
            } else if (d.bookingRef?._id) {
                const itinList = itineraryByBookingId.get(String(d.bookingRef._id));
                if (Array.isArray(itinList) && itinList.length > 0) {
                    const dDateStr = d.date ? new Date(d.date).toISOString().split('T')[0] : '';
                    const matchItin = itinList.find(it => {
                        const itDate = it.date ? new Date(it.date).toISOString().split('T')[0] : '';
                        return (d.dayNo && it.dayNo === d.dayNo) || (dDateStr && itDate === dDateStr);
                    });
                    if (matchItin && (matchItin.ownerName || matchItin.vendorName)) {
                        d.vendorName = matchItin.ownerName || matchItin.vendorName;
                        d.ownerName = d.vendorName;
                        if (matchItin.buyAmount !== undefined && !d.vendorPayout) {
                            d.vendorPayout = Number(matchItin.buyAmount) || 0;
                        }
                    }
                }
            }
        }
    }
        
    sortDutiesChronologically(duties);

    res.json(duties);
});

// @desc    Create a DRS duty (Direct or Linked from Booking/Lead/Client)
// @route   POST /api/drs
// @access  Private/AdminOrExecutive
const createDRSDuty = asyncHandler(async (req, res) => {
    let {
        company, clientName, mobileNumber, hotel, date, endDate, time,
        carType, customCarNumber, driver, customDriverName, vehicle, itinerary,
        revenue, cOut, status, km,
        leadId, bookingId, bookingRef, pickupPoint, duty: dutyText, guestRemarks,
        createConfirmedBooking, advancePaid, paymentMode, bankAccountId, paymentReference, notes,
        vendorName, ownerName, isOutsideCar, vendorPayout, buyAmount
    } = req.body;

    const dutyDate = date ? new Date(date) : new Date();
    const endDateObj = endDate ? new Date(endDate) : dutyDate;
    const totalDays = Math.max(1, Math.round((endDateObj - dutyDate) / (1000 * 60 * 60 * 24)) + 1);

    const totalRev = Number(revenue) || 0;
    const advance = Number(advancePaid) || 0;
    const balanceDue = Math.max(0, totalRev - advance);

    let createdBooking = null;

    // Direct Operations Booking: Auto-create Confirmed Booking if requested or direct
    if (createConfirmedBooking && !bookingRef && !bookingId) {
        const clientCode = await getNextClientCode(company, dutyDate);
        bookingId = clientCode;

        // 1. Client resolution
        let client = null;
        const cleanM1 = String(mobileNumber || '').replace(/[^0-9]/g, '');
        if (cleanM1.length >= 10 && !cleanM1.startsWith('0000000000')) {
            client = await Client.findOne({ company, mobile: mobileNumber });
        }
        if (!client) {
            client = await Client.create({
                company,
                name: clientName || 'Guest (TBA)',
                mobile: (mobileNumber && mobileNumber !== 'TBA') ? mobileNumber : `DRS-${Date.now().toString().slice(-6)}`,
                clientType: 'Direct',
                totalBilled: totalRev,
                totalPaid: advance,
                balance: balanceDue
            });
        } else {
            client.totalBilled += totalRev;
            client.totalPaid += advance;
            client.balance += balanceDue;
            await client.save();
        }

        // 2. Ledger Bill Entry
        await LedgerEntry.create({
            client: client._id,
            company,
            type: 'Bill',
            amount: totalRev,
            date: dutyDate,
            description: `Booking Confirmed (${clientCode}) - ${clientName || 'Guest'}`,
            referenceId: null
        });

        // 3. Advance Payment Entry
        let createdAdvLedgerId = null;
        if (advance > 0) {
            const advLedger = await LedgerEntry.create({
                client: client._id,
                company,
                type: 'Advance',
                amount: advance,
                date: dutyDate,
                description: `Advance received for Booking ${clientCode} via ${paymentMode || 'Cash'} ${paymentReference ? `(Ref: ${paymentReference})` : ''}`,
                referenceId: null,
                bankName: (paymentMode && /cash/i.test(paymentMode)) ? 'Cash' : '',
                paymentMode: paymentMode || 'Cash'
            });
            createdAdvLedgerId = advLedger._id;

            // 4. Cash / Bank Transaction
            const isCash = (
                paymentMode === 'Cash' ||
                paymentMode === 'Driver Cash' ||
                paymentMode === 'Cash to Company' ||
                (paymentMode && paymentMode.toLowerCase().includes('cash'))
            );

            if (isCash) {
                try {
                    await CashTransaction.create({
                        company,
                        type: 'IN',
                        amount: advance,
                        category: 'Booking Advance',
                        reference: paymentReference || '',
                        description: `Advance Payment Received - ${clientName || 'Guest'} (${clientCode})`,
                        clientRef: client._id,
                        guestName: clientName || '',
                        sourceId: advLedger._id,
                        sourceType: 'LedgerEntry',
                        date: dutyDate,
                        createdBy: req.user ? req.user._id : null
                    });
                    await Company.findByIdAndUpdate(company, {
                        $inc: { cashBalance: advance }
                    });
                } catch (cErr) {
                    console.error('Error creating cash transaction for DRS advance:', cErr);
                }
            } else if (bankAccountId) {
                const bank = await BankAccount.findById(bankAccountId);
                if (bank) {
                    advLedger.bankName = bank.bankName || '';
                    advLedger.paymentMode = bank.bankName || paymentMode || '';
                    await advLedger.save();
                    await BankTransaction.create({
                        company,
                        bankAccount: bank._id,
                        bankName: bank.bankName || '',
                        type: 'IN',
                        amount: advance,
                        category: 'Booking Advance',
                        paymentMode: paymentMode || 'UPI / QR Code',
                        reference: paymentReference || '',
                        description: `Advance Payment Received - ${clientName || 'Guest'} (${clientCode})`,
                        clientRef: client._id,
                        sourceId: advLedger._id,
                        sourceType: 'LedgerEntry',
                        date: dutyDate,
                        createdBy: req.user ? req.user._id : null
                    });
                    await BankAccount.findByIdAndUpdate(bank._id, { $inc: { currentBalance: advance } });
                }
            }
        }

        const incomingVehicles = (Array.isArray(req.body.vehicles) && req.body.vehicles.length > 0)
            ? req.body.vehicles
            : [{
                carType: carType || 'Sedan',
                driver: driver || null,
                vehicle: vehicle || null,
                customDriverName: customDriverName || '',
                driverMobile: req.body.driverMobile || '',
                customCarNumber: customCarNumber || '',
                vendorName: vendorName || ownerName || '',
                vendorPayout: Number(vendorPayout || buyAmount) || 0,
                isOutsideCar: Boolean(isOutsideCar || vendorName || ownerName || (!vehicle && customCarNumber))
            }];

        const numCars = incomingVehicles.length;
        const displayVehicleType = incomingVehicles.map(v => v.carType || 'Sedan').filter((val, idx, arr) => arr.indexOf(val) === idx).join(' + ') || (carType || 'Sedan');

        // Build multi-day, multi-vehicle itinerary for Booking
        const bookingItinerary = [];
        for (let i = 0; i < totalDays; i++) {
            const dayDate = new Date(dutyDate);
            dayDate.setDate(dutyDate.getDate() + i);
            const dText = i === 0 ? (dutyText || itinerary || 'City Duty') : (i === totalDays - 1 ? 'City Tour & Drop' : 'City Sightseeing');
            for (let vIdx = 0; vIdx < incomingVehicles.length; vIdx++) {
                const vItem = incomingVehicles[vIdx];
                const cleanDriverId = (vItem.driver && mongoose.isValidObjectId(vItem.driver)) ? vItem.driver : null;
                const cleanVehicleId = (vItem.vehicle && mongoose.isValidObjectId(vItem.vehicle)) ? vItem.vehicle : null;
                const isOutsideVehicle = Boolean(vItem.isOutsideCar || vItem.vendorName || (!cleanVehicleId && vItem.customCarNumber));
                bookingItinerary.push({
                    dayNo: i + 1,
                    carIndex: vIdx + 1,
                    date: dayDate,
                    time: time || '09:00 AM',
                    pickupPoint: pickupPoint || hotel || '',
                    duty: dText,
                    description: dText,
                    vehicleType: vItem.carType || carType || 'Sedan',
                    vehicleCount: 1,
                    amount: (i === 0 && vIdx === 0) ? totalRev : 0,
                    driver: cleanDriverId,
                    vehicle: cleanVehicleId,
                    driverName: vItem.customDriverName || '',
                    driverPhone: vItem.driverMobile || req.body.driverMobile || '',
                    vehicleNumber: vItem.customCarNumber || '',
                    isOutsideCar: isOutsideVehicle,
                    ownerName: vItem.vendorName || '',
                    vendorName: vItem.vendorName || '',
                    buyAmount: Number(vItem.vendorPayout) || 0
                });
            }
        }

        // 5. Booking Document
        createdBooking = await Booking.create({
            bookingId: clientCode,
            clientCode: clientCode,
            company,
            client: client._id,
            salesPerson: req.user ? req.user.name : 'Operations',
            source: req.body.source ? String(req.body.source).trim() : (hotel ? 'Hotel' : 'Walk-in'),
            bookingReference: 'Direct',
            clientName: clientName || 'Guest (TBA)',
            mobileNumber: mobileNumber || 'TBA',
            bookingDate: new Date(),
            travelStartDate: dutyDate,
            travelEndDate: endDateObj,
            vehicleType: displayVehicleType,
            numberOfCars: numCars,
            itinerary: bookingItinerary,
            totalAmount: totalRev,
            advancePaid: advance,
            advanceDate: advance > 0 ? dutyDate : null,
            balanceDue: balanceDue,
            bookingStatus: 'Confirmed',
            paymentStatus: (advance >= totalRev && totalRev > 0) ? 'Full Received' : (advance > 0 ? 'Advance Received' : 'No Advance'),
            notes: notes || guestRemarks || 'Direct Instant Booking from Live DRS'
        });

        // Automatically create and link Lead so DRS direct bookings reflect in Sales Leads and Conversion sheet
        let createdLead = null;
        try {
            createdLead = await Lead.create({
                leadId: clientCode,
                clientCode: clientCode,
                company,
                client: client._id,
                clientName: clientName || 'Guest (TBA)',
                mobileNumber: mobileNumber || 'TBA',
                salesPerson: req.user ? req.user.name : 'Operations',
                salesUser: req.user ? req.user._id : null,
                bookingReference: 'Direct',
                source: req.body.source ? String(req.body.source).trim() : (hotel ? 'Hotel' : 'Walk-in'),
                leadDate: dutyDate,
                advanceDate: advance > 0 ? dutyDate : null,
                advancePayment: advance || 0,
                totalAmount: totalRev,
                status: 'Confirmed',
                priority: 'Hot',
                bookingId: clientCode,
                bookingRef: createdBooking._id,
                travelStartDate: dutyDate,
                travelEndDate: endDateObj,
                carType: displayVehicleType || (incomingVehicles[0] && incomingVehicles[0].carType) || 'Sedan',
                numberOfCars: numCars || 1,
                vehicleType: displayVehicleType,
                itinerary: bookingItinerary,
                notes: notes || guestRemarks || 'Direct Instant Booking from Live DRS'
            });
            createdBooking.lead = createdLead._id;
            await createdBooking.save();
            leadId = createdLead._id;
        } catch (leadErr) {
            console.error('Error creating linked Lead from Live DRS booking:', leadErr);
        }

        // Link Ledger Entries & Financial Transactions to createdBooking
        try {
            await LedgerEntry.updateMany(
                { client: client._id, referenceId: null, description: { $regex: clientCode } },
                { $set: { referenceId: createdBooking._id } }
            );
            if (createdAdvLedgerId) {
                await BankTransaction.updateMany(
                    { sourceId: createdAdvLedgerId },
                    { $set: { bookingRef: createdBooking._id, leadRef: leadId || null } }
                );
                await CashTransaction.updateMany(
                    { sourceId: createdAdvLedgerId },
                    { $set: { bookingRef: createdBooking._id, leadRef: leadId || null, bookingId: clientCode } }
                );
            }
        } catch (ledgerSyncErr) {
            console.error('Error updating ledger reference for direct booking:', ledgerSyncErr);
        }

        bookingRef = createdBooking._id;
    } else if (!createConfirmedBooking && !bookingRef && !bookingId) {
        // Direct inquiry / unconfirmed DRS booking -> Create an Open Lead in Lead Generation
        try {
            const clientCode = await getNextClientCode(company, dutyDate);
            bookingId = clientCode;

            let client = null;
            const cleanM2 = String(mobileNumber || '').replace(/[^0-9]/g, '');
            if (cleanM2.length >= 10 && !cleanM2.startsWith('0000000000')) {
                client = await Client.findOne({ company, mobile: mobileNumber });
            }
            if (!client) {
                client = await Client.create({
                    company,
                    name: clientName || 'Guest (TBA)',
                    mobile: (mobileNumber && mobileNumber !== 'TBA') ? mobileNumber : `DRS-${Date.now().toString().slice(-6)}`,
                    clientType: 'Direct',
                    totalBilled: 0,
                    totalPaid: advance,
                    balance: 0
                });
            }

            const incomingVehiclesForOpen = (Array.isArray(req.body.vehicles) && req.body.vehicles.length > 0)
                ? req.body.vehicles
                : [{ carType: carType || 'Sedan' }];
            const numCarsOpen = incomingVehiclesForOpen.length;
            const displayVehicleTypeOpen = incomingVehiclesForOpen.map(v => v.carType || 'Sedan').filter((val, idx, arr) => arr.indexOf(val) === idx).join(' + ') || (carType || 'Sedan');

            const openLead = await Lead.create({
                leadId: clientCode,
                clientCode: clientCode,
                company,
                client: client ? client._id : null,
                clientName: clientName || 'Guest (TBA)',
                mobileNumber: mobileNumber || 'TBA',
                salesPerson: req.user ? req.user.name : 'Operations',
                salesUser: req.user ? req.user._id : null,
                bookingReference: 'Direct',
                source: req.body.source ? String(req.body.source).trim() : (hotel ? 'Hotel' : 'Walk-in'),
                leadDate: dutyDate,
                advanceDate: advance > 0 ? dutyDate : null,
                advancePayment: advance || 0,
                totalAmount: totalRev,
                status: 'New',
                priority: 'Hot',
                travelStartDate: dutyDate,
                travelEndDate: endDateObj,
                carType: displayVehicleTypeOpen || 'Sedan',
                numberOfCars: numCarsOpen || 1,
                vehicleType: displayVehicleTypeOpen,
                notes: notes || guestRemarks || 'Direct Booking from Live DRS'
            });
            leadId = openLead._id;
        } catch (unconfLeadErr) {
            console.error('Error creating unconfirmed Lead from Live DRS:', unconfLeadErr);
        }
    }

    // Ensure leadId is a valid ObjectId (if string clientCode was passed, resolve it)
    let validLeadObjectId = null;
    if (leadId) {
        if (mongoose.isValidObjectId(leadId)) {
            validLeadObjectId = leadId;
        } else {
            try {
                const matchedLead = await Lead.findOne({
                    company,
                    $or: [{ leadId: String(leadId) }, { clientCode: String(leadId) }]
                }).select('_id');
                if (matchedLead) validLeadObjectId = matchedLead._id;
            } catch (err) {
                console.error('Error resolving leadId to ObjectId:', err);
            }
        }
    }

    // Create DRS Duties for each day and each vehicle
    const createdDuties = [];
    const { syncOutsideCarFromDuty } = require('../utils/outsideCarSync');
    const incomingVehicles = (Array.isArray(req.body.vehicles) && req.body.vehicles.length > 0)
        ? req.body.vehicles
        : [{
            carType: carType || 'Sedan',
            driver: driver || null,
            vehicle: vehicle || null,
            customDriverName: customDriverName || '',
            driverMobile: req.body.driverMobile || '',
            customCarNumber: customCarNumber || '',
            vendorName: vendorName || ownerName || '',
            vendorPayout: Number(vendorPayout || buyAmount) || 0,
            isOutsideCar: Boolean(isOutsideCar || vendorName || ownerName || (!vehicle && customCarNumber))
        }];

    for (let i = 0; i < totalDays; i++) {
        const dayDate = new Date(dutyDate);
        dayDate.setDate(dutyDate.getDate() + i);
        const dText = i === 0 ? (dutyText || itinerary || 'City Duty') : (i === totalDays - 1 ? 'City Tour & Drop' : 'City Sightseeing');

        for (let vIdx = 0; vIdx < incomingVehicles.length; vIdx++) {
            const vItem = incomingVehicles[vIdx];
            const cleanDriverId = (vItem.driver && mongoose.isValidObjectId(vItem.driver)) ? vItem.driver : null;
            const cleanVehicleId = (vItem.vehicle && mongoose.isValidObjectId(vItem.vehicle)) ? vItem.vehicle : null;
            const isOutside = Boolean(vItem.isOutsideCar || vItem.vendorName || (!cleanVehicleId && vItem.customCarNumber));
            const vPayout = Number(vItem.vendorPayout) || 0;
            const effDriverMobile = vItem.driverMobile || req.body.driverMobile || '';

            const duty = await DRSDuty.create({
                company,
                clientName: clientName || 'Guest (TBA)',
                mobileNumber: mobileNumber || '',
                hotel: hotel || '',
                date: dayDate,
                time: time || '09:00 AM',
                carType: vItem.carType || carType || 'Sedan',
                customCarNumber: vItem.customCarNumber || '',
                driver: cleanDriverId,
                customDriverName: vItem.customDriverName || '',
                driverMobile: effDriverMobile,
                vehicle: cleanVehicleId,
                itinerary: dText,
                duty: dText,
                dayNo: i + 1,
                carIndex: vIdx + 1,
                pickupPoint: pickupPoint || hotel || '',
                revenue: (i === 0 && vIdx === 0) ? totalRev : 0,
                advancePaid: (i === 0 && vIdx === 0) ? advance : 0,
                km: km || '',
                cOut: cOut || '',
                paymentStatus: (advance >= totalRev && totalRev > 0) ? 'Full Received' : (advance > 0 ? 'Advance Received' : 'Pending'),
                status: status || (cleanDriverId || vItem.customDriverName ? 'Assigned' : 'Scheduled'),
                stayType: req.body.stayType || 'Same Day Return',
                leadId: validLeadObjectId || null,
                bookingId: bookingId || null,
                bookingRef: bookingRef || null,
                guestRemarks: guestRemarks || '',
                isOutsideCar: isOutside,
                vendorName: vItem.vendorName || '',
                ownerName: vItem.vendorName || '',
                vendorPayout: vPayout,
                isDirectBooking: !bookingRef
            });

            if (isOutside) {
                try {
                    await syncOutsideCarFromDuty(duty, createdBooking);
                } catch (scErr) {
                    console.error('Error syncing outside vehicle in createDRSDuty:', scErr);
                }
            }

            createdDuties.push(duty);
        }
    }

    const firstDuty = createdDuties[0];

    if (createdBooking) {
        createdBooking.drsDuties = createdDuties.map(d => d._id);
        await createdBooking.save();
    }

    const populated = await DRSDuty.findById(firstDuty._id)
        .populate('driver', 'name mobile')
        .populate('vehicle', 'carNumber model type brand')
        .populate('leadId', 'clientName leadId status')
        .populate('bookingRef', 'bookingId clientCode clientName totalAmount advancePaid guestFuelFilled guestFuelAmount balanceDue bookingStatus travelStartDate travelEndDate itinerary vehicleType');

    res.status(201).json({
        duty: populated,
        createdDuties,
        totalDaysCreated: createdDuties.length,
        booking: createdBooking,
        clientCode: bookingId || firstDuty.bookingId,
        message: totalDays > 1
            ? `Successfully created ${totalDays} daily DRS duties from ${dutyDate.toISOString().split('T')[0]} to ${endDateObj.toISOString().split('T')[0]}`
            : (createdBooking ? 'Duty created and Confirmed Booking generated successfully' : 'DRS Duty created successfully')
    });
});

// @desc    Update a DRS duty (including assigning driver/vehicle and cascading changes to Booking, Client, Lead)
// @route   PUT /api/drs/:id
// @access  Private/AdminOrExecutive
const updateDRSDuty = asyncHandler(async (req, res) => {
    const duty = await DRSDuty.findById(req.params.id);

    if (!duty) {
        res.status(404);
        throw new Error('Duty not found');
    }

    const oldClientName = duty.clientName;
    const oldMobile = duty.mobileNumber;

    // ---------------------------------------------------------------
    // GUARD: For duties linked to a main Booking, guest name and
    // check-out (trip end) must be changed from main Bookings only.
    // ---------------------------------------------------------------
    {
        let linkedBkg = null;
        if (duty.bookingRef) {
            linkedBkg = await Booking.findById(duty.bookingRef).select('clientName travelStartDate travelEndDate bookingId clientCode').lean();
        }
        if (!linkedBkg && duty.bookingId && duty.bookingId !== 'DIRECT' && duty.bookingId !== 'N/A') {
            linkedBkg = await Booking.findOne({ company: duty.company, $or: [{ bookingId: duty.bookingId }, { clientCode: duty.bookingId }] })
                .select('clientName travelStartDate travelEndDate bookingId clientCode').lean();
        }
        if (linkedBkg) {
            const bkgCode = linkedBkg.clientCode || linkedBkg.bookingId || '';
            if (req.body.clientName !== undefined) {
                const newName = String(req.body.clientName || '').trim().toLowerCase();
                const curName = String(duty.clientName || '').trim().toLowerCase();
                if (newName && newName !== curName) {
                    res.status(400);
                    throw new Error(`Guest name cannot be changed from Live DRS. Please update it from main Bookings (${bkgCode} → Edit Booking).`);
                }
            }
            if (req.body.date !== undefined && req.body.date) {
                const toIST = (v) => {
                    const d = new Date(v);
                    if (isNaN(d.getTime())) return '';
                    return new Date(d.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
                };
                const newDateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date)) ? String(req.body.date) : toIST(req.body.date);
                const curDateStr = duty.date ? toIST(duty.date) : '';
                const startStr = linkedBkg.travelStartDate ? toIST(linkedBkg.travelStartDate) : '';
                const endStr = linkedBkg.travelEndDate ? toIST(linkedBkg.travelEndDate) : '';
                if (newDateStr && newDateStr !== curDateStr && ((endStr && newDateStr > endStr) || (startStr && newDateStr < startStr))) {
                    res.status(400);
                    throw new Error(`Check-out / trip dates cannot be changed from Live DRS (booking ${bkgCode} is ${startStr} to ${endStr}). Please update from main Bookings.`);
                }
            }
            if (req.body.cOut !== undefined && req.body.cOut !== null && String(req.body.cOut).trim() !== '' && linkedBkg.travelEndDate) {
                const endD = new Date(new Date(linkedBkg.travelEndDate).getTime() + 5.5 * 3600000);
                const endDDMM = `${String(endD.getUTCDate()).padStart(2, '0')}-${String(endD.getUTCMonth() + 1).padStart(2, '0')}`;
                const norm = (s) => String(s).trim().replace(/[./]/g, '-').split('-').slice(0, 2).map(p => p.padStart(2, '0')).join('-');
                const newCOut = norm(req.body.cOut);
                const curCOut = duty.cOut ? norm(duty.cOut) : endDDMM;
                if (newCOut !== curCOut && newCOut !== endDDMM) {
                    res.status(400);
                    throw new Error(`Check-out (C/Out ${endDDMM}) cannot be changed from Live DRS. Please update the trip end date from main Bookings (${bkgCode} → Edit Booking).`);
                }
            }
        }
    }

    const updatePayload = { ...req.body };
    if (updatePayload.bookingRef && typeof updatePayload.bookingRef === 'object' && updatePayload.bookingRef._id) {
        updatePayload.bookingRef = updatePayload.bookingRef._id;
    }
    if (updatePayload.leadId && typeof updatePayload.leadId === 'object' && updatePayload.leadId._id) {
        updatePayload.leadId = updatePayload.leadId._id;
    }
    if (updatePayload.duty !== undefined) {
        updatePayload.itinerary = updatePayload.duty;
    }
    if (updatePayload.hotel !== undefined && updatePayload.pickupPoint === undefined) {
        updatePayload.pickupPoint = updatePayload.hotel;
    }

    // Sanitize driver ObjectId / Outside Driver
    if (updatePayload.driver !== undefined) {
        if (!updatePayload.driver || updatePayload.driver === 'custom' || updatePayload.driver === 'null') {
            updatePayload.driver = null;
        } else if (typeof updatePayload.driver === 'object' && updatePayload.driver._id) {
            updatePayload.driver = updatePayload.driver._id;
        } else if (typeof updatePayload.driver === 'string' && !mongoose.Types.ObjectId.isValid(updatePayload.driver)) {
            updatePayload.driver = null;
        }

        // If driver assigned, sync customDriverName & driverMobile with User record
        if (updatePayload.driver) {
            const drvUser = await User.findById(updatePayload.driver).select('name mobile phone').lean();
            if (drvUser) {
                updatePayload.customDriverName = drvUser.name;
                updatePayload.driverMobile = drvUser.mobile || drvUser.phone || '';
            }
        }
    }

    // Sanitize vehicle ObjectId / Outside Vehicle
    if (updatePayload.vehicle !== undefined) {
        if (!updatePayload.vehicle || updatePayload.vehicle === 'custom' || updatePayload.vehicle === 'null') {
            updatePayload.vehicle = null;
        } else if (typeof updatePayload.vehicle === 'object' && updatePayload.vehicle._id) {
            updatePayload.vehicle = updatePayload.vehicle._id;
        } else if (typeof updatePayload.vehicle === 'string' && !mongoose.Types.ObjectId.isValid(updatePayload.vehicle)) {
            updatePayload.vehicle = null;
        }

        // If vehicle assigned, sync customCarNumber with Vehicle record
        if (updatePayload.vehicle) {
            const vehObj = await Vehicle.findById(updatePayload.vehicle).select('carNumber model type').lean();
            if (vehObj) {
                updatePayload.customCarNumber = vehObj.carNumber;
                if (!updatePayload.carType) updatePayload.carType = vehObj.type || vehObj.model || 'Sedan';
            }
        }
    }

    // Outside car / Vendor handling
    if (updatePayload.vendorName !== undefined) {
        updatePayload.vendorName = String(updatePayload.vendorName || '').trim();
        updatePayload.ownerName = updatePayload.vendorName;
    }
    if (updatePayload.ownerName !== undefined && !updatePayload.vendorName) {
        updatePayload.vendorName = String(updatePayload.ownerName || '').trim();
    }
    if (updatePayload.vendorPayout !== undefined) {
        updatePayload.vendorPayout = Number(updatePayload.vendorPayout) || 0;
    } else if (updatePayload.buyAmount !== undefined) {
        updatePayload.vendorPayout = Number(updatePayload.buyAmount) || 0;
    }

    // Auto-match fleet vehicle if customCarNumber matches our company fleet
    const plateDigits = String(updatePayload.customCarNumber || (duty.vehicle?.carNumber) || '').replace(/[^0-9]/g, '').slice(-4);
    let matchedCompanyFleet = null;
    if (plateDigits) {
        matchedCompanyFleet = await Vehicle.findOne({
            company: duty.company,
            isOutsideCar: { $ne: true },
            carNumber: { $regex: new RegExp(plateDigits) }
        }).select('_id carNumber isOutsideCar').lean();
    }

    if (matchedCompanyFleet) {
        updatePayload.vehicle = matchedCompanyFleet._id;
        updatePayload.customCarNumber = matchedCompanyFleet.carNumber;
        updatePayload.isOutsideCar = false;
        updatePayload.vendorName = '';
        updatePayload.ownerName = '';
        updatePayload.vendorPayout = 0;
    } else if (updatePayload.vehicle) {
        const vehCheck = await Vehicle.findById(updatePayload.vehicle).select('isOutsideCar ownerName').lean();
        if (vehCheck && vehCheck.isOutsideCar) {
            updatePayload.isOutsideCar = true;
            if (!updatePayload.vendorName && vehCheck.ownerName) {
                updatePayload.vendorName = vehCheck.ownerName;
                updatePayload.ownerName = vehCheck.ownerName;
            }
        } else {
            updatePayload.isOutsideCar = false;
            updatePayload.vendorName = '';
            updatePayload.ownerName = '';
            updatePayload.vendorPayout = 0;
        }
    } else if (updatePayload.vendorName || updatePayload.ownerName || (!updatePayload.vehicle && updatePayload.customCarNumber)) {
        updatePayload.isOutsideCar = true;
    }

    const updatedDuty = await DRSDuty.findByIdAndUpdate(
        req.params.id,
        updatePayload,
        { new: true, runValidators: true }
    )
    .populate('driver', 'name mobile phone')
    .populate('vehicle', 'carNumber model type brand ownerName isOutsideCar buyAmount')
    .populate('leadId', 'clientName leadId status')
    .populate('bookingRef', 'bookingId clientCode clientName totalAmount advancePaid guestFuelFilled guestFuelAmount balanceDue bookingStatus');

    const clientNameChanged = updatedDuty.clientName && updatedDuty.clientName !== oldClientName;
    const mobileChanged = updatedDuty.mobileNumber && updatedDuty.mobileNumber !== oldMobile;
    const bkgRefId = updatedDuty.bookingRef?._id || updatedDuty.bookingRef || duty.bookingRef;

    // -------------------------------------------------------------
    // CASCADE SYNC 1: SIBLING DRS DUTIES (Same booking/client)
    // -------------------------------------------------------------
    try {
        if (clientNameChanged || mobileChanged || req.body.guestFuelFilled !== undefined || req.body.guestFuelAmount !== undefined || req.body.advancePaid !== undefined) {
            if (bkgRefId || updatedDuty.bookingId) {
                const sibOr = [];
                if (bkgRefId) sibOr.push({ bookingRef: bkgRefId });
                if (updatedDuty.bookingId) sibOr.push({ bookingId: updatedDuty.bookingId });
                if (sibOr.length > 0) {
                    await DRSDuty.updateMany(
                        {
                            _id: { $ne: updatedDuty._id },
                            $or: sibOr
                        },
                        {
                            $set: {
                                ...(clientNameChanged && { clientName: updatedDuty.clientName }),
                                ...(mobileChanged && { mobileNumber: updatedDuty.mobileNumber }),
                                ...(req.body.guestFuelFilled !== undefined && { guestFuelFilled: Boolean(req.body.guestFuelFilled) }),
                                ...(req.body.guestFuelAmount !== undefined && { guestFuelAmount: Number(req.body.guestFuelAmount) || 0 }),
                                ...(req.body.advancePaid !== undefined && { advancePaid: Number(req.body.advancePaid) || 0 })
                            }
                        }
                    );
                }
            }
        }
    } catch (sibErr) {
        console.error('Error syncing sibling DRS duties:', sibErr);
    }

    // -------------------------------------------------------------
    // CASCADE SYNC 2: CONFIRMED BOOKING (Full 2-Way Sync)
    // -------------------------------------------------------------
    if (bkgRefId || updatedDuty.bookingId) {
        try {
            const bkgOr = [];
            if (bkgRefId) bkgOr.push({ _id: bkgRefId });
            if (updatedDuty.bookingId) {
                bkgOr.push({ bookingId: updatedDuty.bookingId });
                bkgOr.push({ clientCode: updatedDuty.bookingId });
            }
            const bkg = await Booking.findOne({ $or: bkgOr });
            if (bkg) {
                const oldTotalAmount = Number(bkg.totalAmount) || 0;

                // Sum all DRS duties belonging to this booking
                const sibQuery = [];
                if (bkg._id) sibQuery.push({ bookingRef: bkg._id });
                if (bkg.bookingId) sibQuery.push({ bookingId: bkg.bookingId });
                if (bkg.clientCode) sibQuery.push({ bookingId: bkg.clientCode });
                sibQuery.push({ _id: updatedDuty._id });

                const allBookingDuties = await DRSDuty.find({ $or: sibQuery });
                const totalDRSFare = allBookingDuties.reduce((s, d) => s + (Number(d.revenue) || 0), 0);

                if (req.body.revenue !== undefined || (totalDRSFare > 0 && totalDRSFare !== oldTotalAmount)) {
                    bkg.totalAmount = totalDRSFare;
                    bkg.packagePrice = totalDRSFare;
                }

                if (updatedDuty.clientName) bkg.clientName = updatedDuty.clientName;
                if (updatedDuty.mobileNumber) bkg.mobileNumber = updatedDuty.mobileNumber;
                if (updatedDuty.hotel) {
                    bkg.pickupLocation = updatedDuty.hotel;
                    bkg.pickupPoint = updatedDuty.hotel;
                }
                if (updatedDuty.carType) {
                    bkg.vehicleType = updatedDuty.carType;
                }
                if (req.body.advancePaid !== undefined) {
                    bkg.advancePaid = Number(req.body.advancePaid) || 0;
                }
                if (req.body.guestFuelFilled !== undefined) {
                    bkg.guestFuelFilled = Boolean(req.body.guestFuelFilled);
                }
                if (req.body.guestFuelAmount !== undefined) {
                    bkg.guestFuelAmount = Number(req.body.guestFuelAmount) || 0;
                }
                // Never deduct less than guest-paid Fuel records (prevents DRS edits from wiping them)
                const fuelDed = await applyGuestFuelFloor(bkg);
                if (bkg.totalAmount > 0 && bkg.balanceDue <= 0) {
                    bkg.paymentStatus = 'Full Received';
                } else if (((bkg.advancePaid || 0) + fuelDed) > 0 && bkg.balanceDue > 0) {
                    bkg.paymentStatus = 'Partial';
                } else {
                    bkg.paymentStatus = 'Pending';
                }

                const dutyDate = updatedDuty.date ? new Date(updatedDuty.date).toISOString().split('T')[0] : '';
                const effectiveDriverId = updatedDuty.driver?._id ? String(updatedDuty.driver._id) : (updatedDuty.driver ? String(updatedDuty.driver) : (updatedDuty.customDriverName ? 'custom' : ''));
                const effectiveDriverName = updatedDuty.customDriverName || updatedDuty.driver?.name || '';
                const effectiveDriverPhone = updatedDuty.driverMobile || updatedDuty.driver?.mobile || updatedDuty.driver?.phone || '';
                const effectiveVehicleId = updatedDuty.vehicle?._id ? String(updatedDuty.vehicle._id) : (updatedDuty.vehicle ? String(updatedDuty.vehicle) : '');
                const effectiveVehicleNumber = updatedDuty.customCarNumber || updatedDuty.vehicle?.carNumber || '';

                if (Array.isArray(bkg.itinerary) && bkg.itinerary.length > 0) {
                    let matched = false;
                    bkg.itinerary = bkg.itinerary.map((item, idx) => {
                        const plainItem = item.toObject ? item.toObject() : { ...item };
                        const itemDate = plainItem.date ? new Date(plainItem.date).toISOString().split('T')[0] : '';
                        const itemDayNo = plainItem.dayNo || (idx + 1);
                        if ((updatedDuty.dayNo && itemDayNo === updatedDuty.dayNo) || (dutyDate && itemDate === dutyDate)) {
                            matched = true;
                            return {
                                ...plainItem,
                                date: updatedDuty.date || plainItem.date,
                                duty: updatedDuty.duty || updatedDuty.itinerary || plainItem.duty,
                                description: updatedDuty.duty || updatedDuty.itinerary || plainItem.description,
                                time: updatedDuty.time || plainItem.time,
                                isApg: (updatedDuty.time || plainItem.time) === 'APG',
                                pickupPoint: updatedDuty.hotel || updatedDuty.pickupPoint || plainItem.pickupPoint || '',
                                vehicleType: updatedDuty.carType || plainItem.vehicleType,
                                km: updatedDuty.km !== undefined ? updatedDuty.km : (plainItem.km || ''),
                                amount: (updatedDuty.revenue !== undefined && Number(updatedDuty.revenue) > 0) ? Number(updatedDuty.revenue) : plainItem.amount,
                                driver: updatedDuty.driver?._id || updatedDuty.driver || null,
                                driverId: effectiveDriverId,
                                driverName: effectiveDriverName,
                                driverPhone: effectiveDriverPhone,
                                vehicle: updatedDuty.vehicle?._id || updatedDuty.vehicle || null,
                                vehicleId: effectiveVehicleId,
                                vehicleNumber: effectiveVehicleNumber,
                                isOutsideCar: Boolean(updatedDuty.isOutsideCar),
                                ownerName: updatedDuty.vendorName || updatedDuty.ownerName || plainItem.ownerName || '',
                                vendorName: updatedDuty.vendorName || updatedDuty.ownerName || plainItem.vendorName || '',
                                buyAmount: updatedDuty.vendorPayout !== undefined ? updatedDuty.vendorPayout : (plainItem.buyAmount || 0)
                            };
                        }
                        return plainItem;
                    });

                    if (!matched) {
                        bkg.itinerary.push({
                            dayNo: updatedDuty.dayNo || (bkg.itinerary.length + 1),
                            date: updatedDuty.date || bkg.travelStartDate || new Date(),
                            time: updatedDuty.time || '09:00 AM',
                            isApg: updatedDuty.time === 'APG',
                            pickupPoint: updatedDuty.hotel || updatedDuty.pickupPoint || '',
                            duty: updatedDuty.duty || updatedDuty.itinerary || 'Scheduled Duty',
                            description: updatedDuty.duty || updatedDuty.itinerary || 'Scheduled Duty',
                            vehicleType: updatedDuty.carType || bkg.vehicleType || 'Innova Crysta',
                            km: updatedDuty.km || '',
                            amount: Number(updatedDuty.revenue) || 0,
                            driver: updatedDuty.driver?._id || updatedDuty.driver || null,
                            driverId: effectiveDriverId,
                            driverName: effectiveDriverName,
                            driverPhone: effectiveDriverPhone,
                            vehicle: updatedDuty.vehicle?._id || updatedDuty.vehicle || null,
                            vehicleId: effectiveVehicleId,
                            vehicleNumber: effectiveVehicleNumber,
                            isOutsideCar: Boolean(updatedDuty.isOutsideCar),
                            ownerName: updatedDuty.vendorName || updatedDuty.ownerName || '',
                            vendorName: updatedDuty.vendorName || updatedDuty.ownerName || '',
                            buyAmount: updatedDuty.vendorPayout !== undefined ? updatedDuty.vendorPayout : 0
                        });
                    }
                    bkg.markModified('itinerary');
                } else {
                    bkg.itinerary = [{
                        dayNo: updatedDuty.dayNo || 1,
                        date: updatedDuty.date || bkg.travelStartDate || new Date(),
                        time: updatedDuty.time || '09:00 AM',
                        isApg: updatedDuty.time === 'APG',
                        pickupPoint: updatedDuty.hotel || updatedDuty.pickupPoint || '',
                        duty: updatedDuty.duty || updatedDuty.itinerary || 'Scheduled Duty',
                        description: updatedDuty.duty || updatedDuty.itinerary || 'Scheduled Duty',
                        vehicleType: updatedDuty.carType || bkg.vehicleType || 'Innova Crysta',
                        km: updatedDuty.km || '',
                        amount: Number(updatedDuty.revenue) || bkg.totalAmount || 0,
                        driver: updatedDuty.driver?._id || updatedDuty.driver || null,
                        driverId: effectiveDriverId,
                        driverName: effectiveDriverName,
                        driverPhone: effectiveDriverPhone,
                        vehicle: updatedDuty.vehicle?._id || updatedDuty.vehicle || null,
                        vehicleId: effectiveVehicleId,
                        vehicleNumber: effectiveVehicleNumber,
                        isOutsideCar: Boolean(updatedDuty.isOutsideCar),
                        ownerName: updatedDuty.vendorName || updatedDuty.ownerName || '',
                        vendorName: updatedDuty.vendorName || updatedDuty.ownerName || '',
                        buyAmount: updatedDuty.vendorPayout !== undefined ? updatedDuty.vendorPayout : 0
                    }];
                    bkg.markModified('itinerary');
                }

                await bkg.save();

                // -------------------------------------------------------------
                // CASCADE SYNC 2.5: SYNC OUTSIDE CAR / VENDOR INTO VEHICLE MODEL
                // -------------------------------------------------------------
                try {
                    const { syncOutsideCarFromDuty } = require('../utils/outsideCarSync');
                    await syncOutsideCarFromDuty(updatedDuty, bkg);
                } catch (outErr) {
                    console.error('Error syncing outside vehicle in updateDRSDuty:', outErr);
                }

                // CASCADE SYNC 3: CLIENT (Clients Directory / Ledger)
                // -------------------------------------------------------------
                if (bkg.client) {
                    const clientDoc = await Client.findById(bkg.client);
                    if (clientDoc) {
                        if (updatedDuty.clientName) clientDoc.name = updatedDuty.clientName;
                        if (oldTotalAmount !== bkg.totalAmount) {
                            const diff = bkg.totalAmount - oldTotalAmount;
                            clientDoc.totalBilled = Math.max(0, (clientDoc.totalBilled || 0) + diff);
                            clientDoc.balance = Math.max(0, (clientDoc.balance || 0) + diff);
                        }
                        await clientDoc.save();
                    }
                } else if (updatedDuty.mobileNumber) {
                    const cleanM3 = String(updatedDuty.mobileNumber || '').replace(/[^0-9]/g, '');
                    if (cleanM3.length >= 10 && !cleanM3.startsWith('0000000000')) {
                        await Client.findOneAndUpdate(
                            { company: updatedDuty.company, mobile: updatedDuty.mobileNumber },
                            { $set: { name: updatedDuty.clientName } }
                        );
                    }
                }

                // -------------------------------------------------------------
                // CASCADE SYNC 4: LEADS (Sales Leads)
                // -------------------------------------------------------------
                const Lead = require('../models/Lead');
                await Lead.updateMany(
                    {
                        $or: [
                            { _id: bkg.lead },
                            { bookingRef: bkg._id },
                            { bookingId: bkg.bookingId },
                            { clientCode: bkg.clientCode },
                            { clientCode: bkg.bookingId }
                        ]
                    },
                    {
                        $set: {
                            ...(updatedDuty.clientName && { clientName: updatedDuty.clientName }),
                            ...(updatedDuty.mobileNumber && { mobileNumber: updatedDuty.mobileNumber }),
                            ...(updatedDuty.hotel && { pickupPoint: updatedDuty.hotel }),
                            ...(updatedDuty.carType && { carType: updatedDuty.carType }),
                            totalAmount: bkg.totalAmount
                        }
                    }
                );

                // -------------------------------------------------------------
                // CASCADE SYNC 5: LEDGER ENTRY (Bill Amount)
                // -------------------------------------------------------------
                await LedgerEntry.findOneAndUpdate(
                    { referenceId: bkg._id, type: 'Bill' },
                    {
                        $set: {
                            amount: bkg.totalAmount,
                            description: `Booking Confirmed (${bkg.bookingCode || bkg.bookingId}) - ${bkg.clientName}`
                        }
                    }
                );
            }
        } catch (syncErr) {
            console.error('Error syncing DRS update back to Booking/Client/Lead:', syncErr);
        }
    } else {
        // If duty is direct or linked to Lead directly
        try {
            const { syncOutsideCarFromDuty } = require('../utils/outsideCarSync');
            await syncOutsideCarFromDuty(updatedDuty);
        } catch (outErr) {
            console.error('Error syncing outside vehicle in standalone updateDRSDuty:', outErr);
        }
        try {
            if (updatedDuty.leadId) {
                const Lead = require('../models/Lead');
                await Lead.findByIdAndUpdate(updatedDuty.leadId, {
                    $set: {
                        ...(updatedDuty.clientName && { clientName: updatedDuty.clientName }),
                        ...(updatedDuty.mobileNumber && { mobileNumber: updatedDuty.mobileNumber }),
                        ...(updatedDuty.hotel && { pickupPoint: updatedDuty.hotel }),
                        ...(updatedDuty.carType && { carType: updatedDuty.carType })
                    }
                });
            }
            if (updatedDuty.mobileNumber) {
                const cleanM4 = String(updatedDuty.mobileNumber || '').replace(/[^0-9]/g, '');
                if (cleanM4.length >= 10 && !cleanM4.startsWith('0000000000')) {
                    await Client.findOneAndUpdate(
                        { company: updatedDuty.company, mobile: updatedDuty.mobileNumber },
                        { $set: { name: updatedDuty.clientName } }
                    );
                }
            }
        } catch (leadClientErr) {
            console.error('Error syncing standalone DRS update to Lead/Client:', leadClientErr);
        }
    }

res.json(updatedDuty);
});

// @desc    Delete a DRS duty
// @route   DELETE /api/drs/:id
// @access  Private/AdminOrExecutive
const deleteDRSDuty = asyncHandler(async (req, res) => {
    const duty = await DRSDuty.findById(req.params.id);

    if (!duty) {
        res.status(404);
        throw new Error('Duty not found');
    }

    // Pull from linked booking's drsDuties array
    if (duty.bookingRef || duty.bookingId) {
        try {
            await Booking.updateMany(
                { $or: [{ _id: duty.bookingRef }, { bookingId: duty.bookingId }] },
                { $pull: { drsDuties: duty._id } }
            );
        } catch (err) {
            console.error('Error pulling deleted duty from booking:', err);
        }
    }

    // Cascade delete linked event / outside Vehicle records
    if (duty.eventId || duty.eventVehicleRef) {
        try {
            const vehIds = [duty.eventVehicleRef, duty.outsideVehicleRef].filter(Boolean);
            if (vehIds.length > 0) {
                await Vehicle.deleteMany({ _id: { $in: vehIds }, isOutsideCar: true });
            }
            if (duty.eventId) {
                const remainingVehicles = await Vehicle.find({ eventId: duty.eventId }).select('dutyAmount').lean();
                const updatedRevenue = remainingVehicles.reduce((sum, v) => sum + (Number(v.dutyAmount) || 0), 0);
                await Event.findByIdAndUpdate(duty.eventId, { $set: { totalRevenue: updatedRevenue } });
            }
        } catch (evDelErr) {
            console.error('Error cascading event vehicle deletion from DRS duty:', evDelErr);
        }
    } else if (duty.outsideVehicleRef || duty.isOutsideCar) {
        try {
            await Vehicle.deleteMany({
                $or: [
                    { drsRef: duty._id },
                    ...(duty.outsideVehicleRef ? [{ _id: duty.outsideVehicleRef, drsRef: duty._id }] : [])
                ],
                isOutsideCar: true
            });
        } catch (outDelErr) {
            console.error('Error deleting standalone outside vehicle from DRS duty:', outDelErr);
        }
    }

    await removeFinancialTransaction({ sourceId: duty._id });
    await duty.deleteOne();
    res.json({ message: 'Duty removed' });
});

// @desc    Get DRS duties by vehicle number and date (for Fuel guest auto-fetch)
// @route   GET /api/drs/:companyId/by-vehicle
// @access  Private/AdminOrExecutive
const getDRSDutiesByVehicle = asyncHandler(async (req, res) => {
    const { vehicleNumber, date } = req.query;

    if (!vehicleNumber || !date) {
        res.status(400);
        throw new Error('vehicleNumber and date are required');
    }

    // Build date range for the specific day (IST-aware via Luxon)
    const { DateTime } = require('luxon');
    const dateStr = typeof date === 'string' ? date.split('T')[0] : new Date(date).toISOString().split('T')[0];
    const dayDT = DateTime.fromISO(dateStr, { zone: 'Asia/Kolkata' });
    const fetchStart = dayDT.startOf('day').minus({ hours: 6 }).toJSDate();
    const fetchEnd = dayDT.endOf('day').toJSDate();

    // Clean vehicle number and create a flexible regex that matches any spacing or dashes (e.g. 'RJ27 TB 0160', 'RJ-27-TB-0160', 'RJ27TB0160')
    const rawNumber = (vehicleNumber || '').split('#')[0].trim();
    const chars = rawNumber.replace(/[\s\-]/g, '').split('');
    const flexRegexPattern = chars.map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\-]*');

    const Vehicle = require('../models/Vehicle');
    const matchingVehicles = await Vehicle.find({
        company: req.params.companyId,
        carNumber: { $regex: flexRegexPattern, $options: 'i' }
    });
    const vehicleIds = matchingVehicles.map(v => v._id);

    const vehicleOrConditions = [
        { customCarNumber: { $regex: flexRegexPattern, $options: 'i' } },
        { vehicleNumber: { $regex: flexRegexPattern, $options: 'i' } }
    ];
    if (vehicleIds.length > 0) {
        vehicleOrConditions.push({ vehicle: { $in: vehicleIds } });
    }

    const duties = await DRSDuty.find({
        company: req.params.companyId,
        date: { $gte: fetchStart, $lte: fetchEnd },
        $or: vehicleOrConditions,
        status: { $nin: ['Cancelled', 'No-show'] }
    })
        .populate('driver', 'name mobile')
        .populate('vehicle', 'carNumber model type brand')
        .populate('leadId', 'clientName leadId status totalAmount')
        .populate({
            path: 'bookingRef',
            select: 'bookingId clientCode clientName totalAmount advancePaid balanceDue bookingStatus client',
            populate: { path: 'client', select: 'name mobile _id' }
        })
        .sort({ time: 1 });

    sortDutiesChronologically(duties);

    res.json(duties);
});

// @desc    Collect payment for a DRS Duty / Booking
// @route   POST /api/drs/:id/collect-payment
// @access  Private/AdminOrExecutive
const collectDRSPayment = asyncHandler(async (req, res) => {
    const { amount, paymentMode, bankAccountId, paymentReference, notes, markFullPaid } = req.body;
    const dutyId = req.params.id;

    let duty = await DRSDuty.findById(dutyId);
    if (!duty) {
        duty = await DRSDuty.findOne({
            $or: [
                { eventVehicleRef: dutyId },
                { outsideVehicleRef: dutyId }
            ]
        });
    }
    if (!duty) {
        res.status(404);
        throw new Error('Duty not found');
    }

    const numAmount = Number(amount) || 0;
    const payMode = paymentMode || 'UPI / QR Code';

    let booking = null;
    if (duty.bookingRef) {
        booking = await Booking.findById(duty.bookingRef).populate('client');
    } else if (duty.bookingId) {
        booking = await Booking.findOne({
            company: duty.company,
            $or: [{ bookingId: duty.bookingId }, { clientCode: duty.bookingId }]
        }).populate('client');
    }

    if (booking) {
        booking.advancePaid = (booking.advancePaid || 0) + numAmount;
        const fuelDed = (booking.guestFuelFilled || Number(booking.guestFuelAmount) > 0) ? (Number(booking.guestFuelAmount) || 0) : 0;
        booking.balanceDue = Math.max(0, (booking.totalAmount || 0) - booking.advancePaid - fuelDed);
        if (markFullPaid || booking.balanceDue === 0) {
            booking.balanceDue = 0;
            booking.paymentStatus = 'Full Received';
        } else if (booking.advancePaid > 0) {
            booking.paymentStatus = 'Advance Received';
        }
        await booking.save();

        if (booking.lead) {
            try {
                await Lead.findByIdAndUpdate(booking.lead, {
                    advancePayment: booking.advancePaid
                });
            } catch (lSyncErr) {
                console.error('Error syncing advance to linked Lead in collectDRSPayment:', lSyncErr);
            }
        }

        // Update Client Ledger & Balance
        let client = booking.client;
        if (!client && booking.mobileNumber && booking.mobileNumber !== 'TBA') {
            client = await Client.findOne({ company: duty.company, mobile: booking.mobileNumber });
        }
        if (client) {
            client.totalPaid = (client.totalPaid || 0) + numAmount;
            client.balance = Math.max(0, (client.totalBilled || 0) - client.totalPaid);
            await client.save();

            await LedgerEntry.create({
                client: client._id,
                company: duty.company,
                type: 'Payment',
                amount: numAmount,
                date: new Date(),
                description: `Payment received for Booking ${booking.bookingId} (${duty.duty || 'Duty'}) via ${payMode} ${paymentReference ? `(Ref: ${paymentReference})` : ''}`,
                referenceId: booking._id
            });
        }

        // Update all DRS duties linked to this booking to sync paymentStatus
        await DRSDuty.updateMany(
            { bookingRef: booking._id },
            { paymentStatus: booking.paymentStatus }
        );
    } else {
        // Direct / Event duty without formal booking
        duty.revenue = Number(duty.revenue) || 0;
        const currentPaid = Number(duty.advancePaid) || 0;
        const newTotalPaid = currentPaid + numAmount;
        duty.advancePaid = newTotalPaid;

        let bankNameStr = '';
        if (bankAccountId) {
            const bDoc = await BankAccount.findById(bankAccountId).select('bankName').lean();
            if (bDoc?.bankName) bankNameStr = bDoc.bankName;
        }
        if (!Array.isArray(duty.paymentHistory)) duty.paymentHistory = [];
        if (numAmount > 0) {
            duty.paymentHistory.push({
                amount: numAmount,
                date: new Date(),
                paymentMode: payMode,
                bankName: bankNameStr,
                bankAccountId: bankAccountId || null,
                reference: paymentReference || '',
                notes: notes || ''
            });
        }

        if (markFullPaid || (duty.revenue > 0 && newTotalPaid >= duty.revenue)) {
            duty.paymentStatus = 'Full Received';
        } else if (newTotalPaid > 0) {
            duty.paymentStatus = 'Advance Received';
        }
        await duty.save();

        if (duty.eventId && numAmount > 0) {
            try {
                await Event.findByIdAndUpdate(duty.eventId, {
                    $inc: { amountReceived: numAmount }
                });
            } catch (evErr) {
                console.error('Error syncing payment to Event:', evErr);
            }
        }
    }

    // Sync to Cash Book or Bank Book
    if (numAmount > 0) {
        const isCash = (
            payMode === 'Cash' ||
            payMode === 'Driver Cash' ||
            payMode === 'Cash to Company' ||
            (payMode && payMode.toLowerCase().includes('cash'))
        );

        if (isCash) {
            try {
                await CashTransaction.create({
                    company: duty.company,
                    type: 'IN',
                    amount: numAmount,
                    category: 'Booking Payment',
                    reference: paymentReference || '',
                    description: `Payment Collected - ${duty.clientName || 'Guest'} (${duty.bookingId || 'DRS'}) via ${payMode}`,
                    bookingRef: duty.bookingRef || null,
                    bookingId: duty.bookingId || '',
                    guestName: duty.clientName || '',
                    sourceId: duty._id,
                    sourceType: 'DRSPayment',
                    date: new Date(),
                    createdBy: req.user._id
                });
                await Company.findByIdAndUpdate(duty.company, {
                    $inc: { cashBalance: numAmount }
                });
            } catch (cErr) {
                console.error('Error creating cash transaction for DRS payment:', cErr);
            }
        } else if (bankAccountId) {
            const bank = await BankAccount.findById(bankAccountId);
            if (bank) {
                bank.currentBalance += numAmount;
                await bank.save();

                await BankTransaction.create({
                    company: duty.company,
                    bankAccount: bank._id,
                    bankName: bank.bankName || '',
                    type: 'IN',
                    amount: numAmount,
                    category: 'Booking Payment',
                    paymentMode: payMode,
                    reference: paymentReference || '',
                    description: `Payment Collected - ${duty.clientName || 'Guest'} (${duty.bookingId || 'DRS'}) via ${payMode}`,
                    sourceId: duty._id,
                    sourceType: 'DRSPayment',
                    date: new Date(),
                    createdBy: req.user._id
                });
            }
        }
    }

    const updated = await DRSDuty.findById(duty._id)
        .populate('driver', 'name mobile')
        .populate('vehicle', 'carNumber model type brand')
        .populate('leadId', 'clientName leadId status')
        .populate({
            path: 'bookingRef',
            select: 'bookingId clientCode clientName totalAmount advancePaid balanceDue bookingStatus travelStartDate travelEndDate itinerary vehicleType client',
            populate: { path: 'client', select: 'name mobile totalBilled totalPaid balance' }
        });

    res.json({
        success: true,
        message: 'Payment collected successfully',
        duty: updated,
        booking: booking
    });
});

// @desc    Get recorded payment history for a DRS / Event Duty
// @route   GET /api/drs/duty/:id/payments
// @access  Private/AdminOrExecutive
const getDRSDutyPayments = asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.json({ dutyId: null, totalPaid: 0, payments: [] });
    }

    let duty = await DRSDuty.findById(id).lean();
    if (!duty) {
        duty = await DRSDuty.findOne({
            $or: [{ eventVehicleRef: id }, { outsideVehicleRef: id }]
        }).lean();
    }

    const searchIds = [new mongoose.Types.ObjectId(id)];
    if (duty?._id && String(duty._id) !== String(id)) searchIds.push(duty._id);
    if (duty?.eventVehicleRef) searchIds.push(duty.eventVehicleRef);
    if (duty?.outsideVehicleRef) searchIds.push(duty.outsideVehicleRef);

    const [cashTxns, bankTxns] = await Promise.all([
        CashTransaction.find({ sourceId: { $in: searchIds }, sourceType: 'DRSPayment' }).sort({ date: 1, createdAt: 1 }).lean(),
        BankTransaction.find({ sourceId: { $in: searchIds }, sourceType: 'DRSPayment' }).sort({ date: 1, createdAt: 1 }).lean()
    ]);

    const historyRows = Array.isArray(duty?.paymentHistory) ? duty.paymentHistory : [];
    const txnRows = [
        ...cashTxns.map(c => ({
            _id: c._id,
            date: c.date || c.createdAt,
            type: 'Payment',
            amount: Number(c.amount) || 0,
            paymentMode: 'Cash',
            bankName: 'Cash',
            reference: c.reference || '',
            description: c.description || 'Payment Received via Cash'
        })),
        ...bankTxns.map(b => ({
            _id: b._id,
            date: b.date || b.createdAt,
            type: 'Payment',
            amount: Number(b.amount) || 0,
            paymentMode: b.paymentMode || b.bankName || 'Bank',
            bankName: b.bankName || '',
            reference: b.reference || '',
            description: b.description || `Payment Received via ${b.bankName || b.paymentMode || 'Bank'}`
        }))
    ];

    const payments = [...txnRows];
    historyRows.forEach(h => {
        const hAmt = Number(h.amount) || 0;
        const hTime = new Date(h.date || Date.now()).getTime();
        const alreadyInTxns = txnRows.some(t =>
            Math.abs((Number(t.amount) || 0) - hAmt) < 0.01 &&
            Math.abs(new Date(t.date || 0).getTime() - hTime) < 120000
        );
        if (!alreadyInTxns && hAmt > 0) {
            payments.push({
                _id: h._id,
                date: h.date || new Date(),
                type: 'Payment',
                amount: hAmt,
                paymentMode: h.paymentMode || 'Cash',
                bankName: h.bankName || (String(h.paymentMode || '').toLowerCase().includes('cash') ? 'Cash' : ''),
                reference: h.reference || '',
                description: h.notes ? `Payment Received via ${h.paymentMode} (${h.notes})` : `Payment Received via ${h.paymentMode}`
            });
        }
    });

    payments.sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));

    const sumPayments = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const totalPaid = Math.max(Number(duty?.advancePaid) || 0, sumPayments);

    if (duty && sumPayments > (Number(duty.advancePaid) || 0)) {
        const rev = Number(duty.revenue) || 0;
        const nextStatus = (rev > 0 && sumPayments >= rev) ? 'Full Received' : 'Advance Received';
        await DRSDuty.findByIdAndUpdate(duty._id, {
            $set: { advancePaid: sumPayments, paymentStatus: nextStatus }
        });
    }

    res.json({
        dutyId: duty?._id || null,
        totalPaid,
        payments
    });
});

// @desc    Admin update of Office -> Pickup & Drop -> Office Extra KM on Duty Slip
// @route   PUT /api/drs/:id/duty-slip-extra-km
// @access  Private/AdminOrExecutive
const updateDutySlipExtraKm = asyncHandler(async (req, res) => {
    const { extraPickupKm, extraReturnKm, extraKm, extraKmNote } = req.body;
    const duty = await DRSDuty.findById(req.params.id);

    if (!duty) {
        res.status(404);
        throw new Error('DRS Duty not found');
    }

    if (req.tenantFilter?.company && String(duty.company) !== String(req.tenantFilter.company)) {
        res.status(403);
        throw new Error('Unauthorized company access');
    }

    const pKm = Math.max(0, Number(extraPickupKm) || 0);
    const rKm = Math.max(0, Number(extraReturnKm) || 0);
    const splitSum = pKm + rKm;
    const finalExtraKm = splitSum > 0 ? splitSum : Math.max(0, Number(extraKm) || 0);

    const existingSlip = duty.dutySlip?.toObject ? duty.dutySlip.toObject() : (duty.dutySlip || {});
    const guestTripKm = Number(existingSlip.totalKm) || 0;
    const totalWithExtraKm = guestTripKm + finalExtraKm;

    duty.dutySlip = {
        ...existingSlip,
        extraPickupKm: pKm,
        extraReturnKm: rKm,
        extraKm: finalExtraKm,
        totalWithExtraKm,
        extraKmNote: String(extraKmNote || '').trim(),
        extraKmUpdatedAt: new Date()
    };

    if (existingSlip.status === 'Closed') {
        const openKmVal = existingSlip.openingKm;
        const closeKmVal = existingSlip.closingKm;
        if (finalExtraKm > 0) {
            duty.km = `${totalWithExtraKm} KM (${guestTripKm} Trip + ${finalExtraKm} Office)`;
        } else if (openKmVal !== null && openKmVal !== undefined && closeKmVal !== null && closeKmVal !== undefined) {
            duty.km = `${guestTripKm} KM (${openKmVal} → ${closeKmVal})`;
        } else {
            duty.km = `${guestTripKm} KM`;
        }
    }

    await duty.save();

    res.json({
        success: true,
        message: 'Extra Office KM saved to Duty Slip',
        dutyId: duty._id,
        dutySlip: duty.dutySlip
    });
});

module.exports = {
    getDRSDuties,
    createDRSDuty,
    updateDRSDuty,
    deleteDRSDuty,
    getDRSDutiesByVehicle,
    collectDRSPayment,
    getDRSDutyPayments,
    updateDutySlipExtraKm
};
