const Attendance = require('../models/Attendance');
const User = require('../models/User');
const Vehicle = require('../models/Vehicle');
const Advance = require('../models/Advance');
const Company = require('../models/Company');
const Parking = require('../models/Parking');
const Loan = require('../models/Loan');
const Allowance = require('../models/Allowance');
const DRSDuty = require('../models/DRSDuty');
const Booking = require('../models/Booking');
const { DateTime } = require('luxon');
const DASHBOARD_CACHE = require('../utils/cache');

// Helper to get current date in IST (format: YYYY-MM-DD)
const getTodayIST = () => {
    return DateTime.now().setZone('Asia/Kolkata').toFormat('yyyy-MM-dd');
};

const fs = require('fs');
const path = require('path');
const logToFile = (msg) => {
    try {
        const logPath = path.join(process.cwd(), 'server_debug.log');
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] DRIVER_CTRL: ${msg}\n`);
    } catch (e) { }
};

// Helper: fetch assigned upcoming duties for driver (from DRSDuty + Booking)
const fetchDriverAssignedDuties = async (driverId, companyId, queryOptions = {}) => {
    try {
        const nowIST = DateTime.now().setZone('Asia/Kolkata');
        const todayStr = nowIST.toFormat('yyyy-MM-dd');
        let dateQuery = {};

        const startOfToday = nowIST.startOf('day').toJSDate();

        if (queryOptions.mode === 'duty-slips') {
            if (queryOptions.month && /^\d{4}-\d{2}$/.test(queryOptions.month)) {
                const [yr, mo] = queryOptions.month.split('-').map(Number);
                const startMonth = DateTime.fromObject({ year: yr, month: mo, day: 1 }, { zone: 'Asia/Kolkata' }).startOf('day').toJSDate();
                const endMonth = DateTime.fromObject({ year: yr, month: mo, day: 1 }, { zone: 'Asia/Kolkata' }).endOf('month').toJSDate();
                dateQuery = { $gte: startMonth, $lte: endMonth };
            } else {
                const startRecent = nowIST.minus({ days: 7 }).startOf('day').toJSDate();
                dateQuery = { $gte: startRecent };
            }
        } else if (queryOptions.month && /^\d{4}-\d{2}$/.test(queryOptions.month)) {
            const [yr, mo] = queryOptions.month.split('-').map(Number);
            const isCurrentMonth = (yr === nowIST.year && mo === nowIST.month);
            const isPastMonth = (yr < nowIST.year || (yr === nowIST.year && mo < nowIST.month));

            if (isPastMonth) {
                // Past month: strictly show Current (Today) and Aane Wali (Upcoming) rides
                return [];
            }

            let startMonth;
            if (isCurrentMonth) {
                // Current month: strictly show Current (Today) and Aane Wali (Upcoming) rides
                startMonth = startOfToday;
            } else {
                startMonth = DateTime.fromObject({ year: yr, month: mo, day: 1 }, { zone: 'Asia/Kolkata' }).startOf('day').toJSDate();
            }
            const endMonth = DateTime.fromObject({ year: yr, month: mo, day: 1 }, { zone: 'Asia/Kolkata' }).endOf('month').toJSDate();
            dateQuery = { $gte: startMonth, $lte: endMonth };
        } else if (queryOptions.from && queryOptions.to) {
            const startFrom = DateTime.fromISO(queryOptions.from, { zone: 'Asia/Kolkata' }).startOf('day').toJSDate();
            const effectiveStart = startFrom < startOfToday ? startOfToday : startFrom;
            const endTo = DateTime.fromISO(queryOptions.to, { zone: 'Asia/Kolkata' }).endOf('day').toJSDate();
            dateQuery = { $gte: effectiveStart, $lte: endTo };
        } else {
            dateQuery = { $gte: startOfToday };
        }

        const driverDoc = await User.findById(driverId).select('name assignedVehicle');
        const driverName = driverDoc?.name?.trim();

        const orConditions = [{ driver: driverId }];
        if (driverName) {
            orConditions.push({ customDriverName: new RegExp(`^${driverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
        }

        const dateOrOpenFilter = {
            $or: [
                { date: dateQuery },
                { 'dutySlip.status': 'Opened' }
            ]
        };

        const duties = await DRSDuty.find({
            company: companyId,
            status: { $nin: ['Cancelled', 'No-show'] },
            $and: [
                { $or: orConditions },
                dateOrOpenFilter
            ]
        })
        .populate('vehicle', 'carNumber model carType type brand')
        .populate('bookingRef', 'bookingId clientCode clientName mobileNumber travelStartDate travelEndDate pickupLocation dropLocation specialRemarks notes itinerary')
        .sort({ date: queryOptions.mode === 'duty-slips' ? -1 : 1, time: 1 });

        return duties.map(d => {
            const dutyIST = d.date ? DateTime.fromJSDate(d.date).setZone('Asia/Kolkata') : null;
            const dutyDateStr = dutyIST ? dutyIST.toFormat('yyyy-MM-dd') : '';
            const isToday = dutyDateStr === todayStr;

            const vehicleNum = d.vehicle?.carNumber || d.customCarNumber || d.vehicleNumber || 'Cab Assigned';
            const vehicleModel = d.vehicle?.carType || d.vehicle?.model || d.carType || 'Cab';

            // Extract guest's full tour plan from bookingRef.itinerary
            const rawTourPlan = (d.bookingRef?.itinerary && Array.isArray(d.bookingRef.itinerary) && d.bookingRef.itinerary.length > 0)
                ? d.bookingRef.itinerary.map(item => {
                    const itemIST = item.date ? DateTime.fromJSDate(new Date(item.date)).setZone('Asia/Kolkata') : null;
                    const itemDateStr = itemIST ? itemIST.toFormat('yyyy-MM-dd') : '';
                    return {
                        dayNo: item.dayNo || 1,
                        dateStr: itemDateStr,
                        dateFormatted: itemIST ? itemIST.toFormat('dd LLL') : '',
                        weekday: itemIST ? itemIST.toFormat('ccc') : '',
                        time: item.time || '',
                        duty: item.duty || item.description || '',
                        description: item.description || '',
                        pickupPoint: item.pickupPoint || '',
                        vehicleNumber: item.vehicleNumber || vehicleNum,
                        vehicleType: item.vehicleType || vehicleModel,
                        isCurrentDay: Boolean(dutyDateStr && itemDateStr === dutyDateStr)
                    };
                })
                : [];

            const tourPlan = rawTourPlan.length > 0 ? rawTourPlan : [{
                dayNo: d.dayNo || 1,
                dateStr: dutyDateStr,
                dateFormatted: dutyIST ? dutyIST.toFormat('dd LLL') : '',
                weekday: dutyIST ? dutyIST.toFormat('ccc') : '',
                time: d.time || '09:00 AM',
                duty: d.duty || d.itinerary || 'Tour Duty',
                description: d.itinerary || d.duty || '',
                pickupPoint: d.pickupPoint || d.hotel || '',
                vehicleNumber: vehicleNum,
                vehicleType: vehicleModel,
                isCurrentDay: true
            }];

            return {
                _id: d._id,
                date: d.date,
                dateStr: dutyDateStr,
                dateFormatted: dutyIST ? dutyIST.toFormat('ccc, dd LLL yyyy') : '',
                time: d.time || '09:00 AM',
                dayNo: d.dayNo || 1,
                clientName: d.clientName || d.bookingRef?.clientName || 'Guest',
                mobileNumber: d.mobileNumber || d.bookingRef?.mobileNumber || '',
                hotel: d.hotel || '',
                pickupPoint: d.pickupPoint || d.bookingRef?.pickupLocation || d.hotel || '',
                dropLocation: d.bookingRef?.dropLocation || '',
                duty: d.duty || d.itinerary || 'Tour Duty',
                itineraryText: d.itinerary || d.duty || '',
                tourPlan,
                carType: vehicleModel,
                vehicleNumber: vehicleNum,
                vehicleId: d.vehicle?._id || null,
                bookingId: d.bookingId || d.bookingRef?.clientCode || d.bookingRef?.bookingId || '',
                bookingRefId: d.bookingRef?._id || null,
                status: d.status || 'Assigned',
                stayType: d.stayType || 'Local',
                km: d.km || '',
                isToday,
                guestRemarks: d.guestRemarks || d.bookingRef?.specialRemarks || d.bookingRef?.notes || '',
                dutySlip: {
                    slipNumber: d.dutySlip?.slipNumber || '',
                    status: d.dutySlip?.status || 'Pending',
                    openingKm: d.dutySlip?.openingKm ?? null,
                    openingKmPhoto: d.dutySlip?.openingKmPhoto || '',
                    openedAt: d.dutySlip?.openedAt || null,
                    openLocation: d.dutySlip?.openLocation || null,
                    closingKm: d.dutySlip?.closingKm ?? null,
                    closingKmPhoto: d.dutySlip?.closingKmPhoto || '',
                    closedAt: d.dutySlip?.closedAt || null,
                    closeLocation: d.dutySlip?.closeLocation || null,
                    totalKm: d.dutySlip?.totalKm || 0,
                    extraPickupKm: d.dutySlip?.extraPickupKm || 0,
                    extraReturnKm: d.dutySlip?.extraReturnKm || 0,
                    extraKm: d.dutySlip?.extraKm || 0,
                    totalWithExtraKm: d.dutySlip?.totalWithExtraKm || d.dutySlip?.totalKm || 0,
                    extraKmNote: d.dutySlip?.extraKmNote || '',
                    extraKmUpdatedAt: d.dutySlip?.extraKmUpdatedAt || null,
                    durationMinutes: d.dutySlip?.durationMinutes || 0,
                    guestSignatureUrl: d.dutySlip?.guestSignatureUrl || '',
                    signedByName: d.dutySlip?.signedByName || '',
                    guestRating: d.dutySlip?.guestRating || 0,
                    tollAmount: d.dutySlip?.tollAmount || 0,
                    parkingAmount: d.dutySlip?.parkingAmount || 0,
                    otherCharges: d.dutySlip?.otherCharges || 0,
                    cashCollected: d.dutySlip?.cashCollected || 0,
                    driverRemarks: d.dutySlip?.driverRemarks || ''
                }
            };
        });
    } catch (err) {
        console.error('fetchDriverAssignedDuties error:', err);
        return [];
    }
};

// @desc    Get driver dashboard / assigned vehicle
// @route   GET /api/driver/dashboard
// @access  Private/Driver
const getDriverDashboard = async (req, res) => {
    const driver = await User.findById(req.user._id).populate('assignedVehicle').populate('company');
    const today = getTodayIST();
    const companyId = driver.company?._id || driver.company;
    
    if (!companyId) {
        logToFile(`SECURITY ALERT: Driver ${req.user._id} (${req.user.name}) has no company! Blocking dashboard.`);
        return res.status(401).json({ message: "No company associated with this account. Please contact admin." });
    }

    logToFile(`getDriverDashboard - User: ${req.user._id}, Company: ${companyId}`);

    // 1. Fetch available vehicles of this company
    // First, identify vehicles currently in use by OTHER drivers in the SAME company
    const activeShifts = await Attendance.find({
        status: 'incomplete',
        company: companyId,
        driver: { $ne: req.user._id }, createdAt: { $gt: new Date(Date.now() - 48 * 60 * 60 * 1000) }
        // Removed 'date: today' because a vehicle shouldn't be reused if ANY incomplete shift exists
    }).select('vehicle');
    const occupiedVehicleIds = activeShifts.map(a => a.vehicle.toString());

    const availableVehicles = await Vehicle.find({
        company: companyId,
        status: 'active',
        isOutsideCar: { $ne: true },
        _id: { $nin: occupiedVehicleIds },
        $or: [
            { currentDriver: null },
            { currentDriver: req.user._id }
        ]
    }).select('carNumber model carType currentDriver');

    logToFile(`getDriverDashboard - User: ${req.user._id}, Comp: ${companyId}, Found: ${availableVehicles.length} vehicles`);

    // 2. Fetch latest attendance records
    // We want the absolutely most relevant one first.
    // First, check for any INCOMPLETE shift (doesn't matter when it started)
    let attendance = await Attendance.findOne({
        driver: req.user._id,
        status: 'incomplete'
    }).sort({ createdAt: -1 }).populate('vehicle', 'carNumber model');

    let effectiveStatus = 'approved';

    if (attendance) {
        // Driver has an active shift
        effectiveStatus = 'active';

        // SYNC: Ensure driver's DB status is 'active' if we found an incomplete shift
        if (driver.tripStatus !== 'active') {
            logToFile(`getDriverDashboard - SYNC: Setting driver ${driver._id} status to active because incomplete shift ${attendance._id} was found.`);
            driver.tripStatus = 'active';
            await driver.save();
        }
    } else {
        // No active shift, check for the latest completed one
        attendance = await Attendance.findOne({
            driver: req.user._id,
            status: 'completed'
        }).sort({ createdAt: -1 }).populate('vehicle', 'carNumber model');

        if (attendance) {
            if (attendance.date === today) {
                // Shift was completed today
                // If admin didn't explicitly approve a new trip yet, keep it as completed
                if (driver.tripStatus === 'approved') {
                    effectiveStatus = 'approved';
                } else if (driver.tripStatus === 'pending_approval') {
                    effectiveStatus = 'pending_approval';
                } else {
                    effectiveStatus = 'completed';
                }
            } else {
                // Shift was from a previous day, allow a new one
                effectiveStatus = 'approved';
            }
        } else {
            // No attendance history at all
            effectiveStatus = 'approved';
        }
    }

    logToFile(`getDriverDashboard - Final Status: ${effectiveStatus}, Current Car: ${attendance?.vehicle?.carNumber || 'None'}`);

    const upcomingRides = await fetchDriverAssignedDuties(req.user._id, companyId);

    res.json({
        driver: {
            _id: driver._id,
            name: driver.name,
            mobile: driver.mobile,
            company: driver.company,
            tripStatus: effectiveStatus,
            nightStayBonus: driver.nightStayBonus !== undefined ? driver.nightStayBonus : 0,
            sameDayReturnBonus: driver.sameDayReturnBonus !== undefined ? driver.sameDayReturnBonus : 0
        },
        vehicle: (attendance?.status === 'incomplete' ? attendance.vehicle : null) || driver.assignedVehicle || null,
        availableVehicles,
        todayAttendance: (attendance && (attendance.date === today || attendance.status === 'incomplete')) ? attendance : null,
        upcomingRides,
        upcomingRidesCount: upcomingRides.length
    });
};

// @desc    Morning Punch-In
// @route   POST /api/driver/punch-in
// @access  Private/Driver
const punchIn = async (req, res) => {
    try {
        const { km, latitude, longitude, address, vehicleId } = req.body;
        logToFile(`PunchIn - Start - KM: ${km}, Vehicle: ${vehicleId}`);

        const selfie = req.files?.['selfie']?.[0]?.path;
        const kmPhoto = req.files?.['kmPhoto']?.[0]?.path;
        const carSelfie = req.files?.['carSelfie']?.[0]?.path;

        const today = getTodayIST();
        const driver = await User.findById(req.user._id).populate('company');
        const companyId = driver.company?._id || driver.company;

        if (!companyId) {
            return res.status(401).json({ message: "No company associated with this account." });
        }

        const photoUploadCount = driver.company?.driverAppSettings?.photoUploadCount ?? 3;
        if (photoUploadCount >= 3) {
            if (!selfie || !kmPhoto || !carSelfie) {
                return res.status(400).json({ message: 'Selfie, KM photo, and Car selfie are mandatory' });
            }
        } else if (photoUploadCount === 2) {
            if (!selfie || !kmPhoto) {
                return res.status(400).json({ message: 'Selfie and KM photo are mandatory' });
            }
        } else if (photoUploadCount === 1) {
            if (!kmPhoto) {
                return res.status(400).json({ message: 'KM photo is mandatory' });
            }
        }

        // Use vehicleId from body OR fallback to assignedVehicle
        const targetVehicleId = vehicleId || driver.assignedVehicle;

        if (!targetVehicleId) {
            return res.status(400).json({ message: 'Please select a vehicle to start your duty' });
        }

        // Check if vehicle is available AND belongs to the same company
        const vehicle = await Vehicle.findOne({ _id: targetVehicleId, company: companyId });
        if (!vehicle) {
            return res.status(404).json({ message: 'Vehicle not found or unauthorized' });
        }

        if (vehicle.currentDriver && vehicle.currentDriver.toString() !== driver._id.toString()) {
            // Check if that owner is actually on a trip
            const otherDriverActive = await Attendance.findOne({
                driver: vehicle.currentDriver,
                status: 'incomplete',
                company: companyId // SAFETY: Filter by company
            });

            if (otherDriverActive) {
                // NEW: Allow login if the existing shift is from a previous day (Stale Shift)
                if (otherDriverActive.date === today) {
                    return res.status(400).json({ message: 'This vehicle is already in use by another driver today' });
                }
                logToFile(`PunchIn - OVERRIDE: Stale shift ${otherDriverActive._id} from ${otherDriverActive.date} found. Allowing company driver takeover.`);
            }
            // If the other driver is NOT active, we allow takeover
            logToFile(`PunchIn - Vehicle takeover from inactive driver ${vehicle.currentDriver} to ${driver._id}`);
        }

        if (driver.tripStatus === 'pending_approval') {
            return res.status(400).json({ message: 'Waiting for Admin approval to start new trip' });
        }

        // Check if already an active punch in
        const existingPunch = await Attendance.findOne({ driver: req.user._id, status: 'incomplete', company: companyId });
        if (existingPunch) {
            return res.status(400).json({ message: 'You have an active shift. Please punch out first.' });
        }

        // Match assigned DRS Duty on this date for this driver/vehicle
        let matchedDRSDuty = null;
        try {
            const DRSDuty = require('../models/DRSDuty');
            const dtIST = DateTime.fromISO(today, { zone: 'Asia/Kolkata' });
            const sDay = dtIST.startOf('day').toJSDate();
            const eDay = dtIST.endOf('day').toJSDate();
            matchedDRSDuty = await DRSDuty.findOne({
                company: driver.company,
                date: { $gte: sDay, $lte: eDay },
                $or: [
                    { driver: req.user._id },
                    { vehicle: targetVehicleId }
                ]
            }).lean();
        } catch (mErr) {
            console.error('Error pre-matching DRS Duty on punchIn:', mErr);
        }

        const attendance = await Attendance.create({
            driver: req.user._id,
            company: driver.company,
            vehicle: targetVehicleId,
            date: today,
            guestName: matchedDRSDuty?.clientName || '',
            dutyType: matchedDRSDuty?.duty || '',
            dutyTime: matchedDRSDuty?.time || '',
            dailyWage: driver.dailyWage || 0, // Capture current wage
            punchIn: {
                km: Number(km),
                selfie: selfie,
                kmPhoto: kmPhoto,
                carSelfie: carSelfie,
                time: new Date(),
                location: { latitude, longitude, address }
            }
        });

        // Update vehicle status
        vehicle.currentDriver = driver._id;
        if (Number(km) > (vehicle.lastOdometer || 0)) {
            vehicle.lastOdometer = Number(km);
        }
        await vehicle.save();

        driver.tripStatus = 'active';
        await driver.save();

        DASHBOARD_CACHE.clear(); // Ensure admins see the update immediately

        res.status(201).json({ message: 'Punched in successfully', attendance });
    } catch (error) {
        logToFile(`PunchIn Error: ${error.message}`);
        console.error('PunchIn Error:', error);
        res.status(500).json({ message: 'Server error during punch in', error: error.message });
    }
};

// @desc    Night Punch-Out
// @route   POST /api/driver/punch-out
// @access  Private/Driver
const punchOut = async (req, res) => {
    const {
        km, latitude, longitude, address,
        fuelFilled, fuelAmounts, fuelKMs, fuelTypes, fuelPaymentSources,
        remarks, // Duty
        parkingPaid,
        parkingAmounts,
        outsideTripOccurred,
        outsideTripType,
        otherRemarks,
        dutyCount,
        specialPay,
        specialPayRemark
    } = req.body;

    const selfie = req.files?.['selfie']?.[0]?.path;
    const kmPhoto = req.files?.['kmPhoto']?.[0]?.path;
    const carSelfie = req.files?.['carSelfie']?.[0]?.path;

    try {
        // Search for ANY incomplete shift for this driver, regardless of the date
        const attendance = await Attendance.findOne({
            driver: req.user._id,
            status: 'incomplete'
        }).sort({ createdAt: -1 });

        if (!attendance) {
            console.error(`[PunchOut Error] No active shift found for driver ${req.user._id} (${req.user.name})`);
            return res.status(400).json({ message: 'No active shift found to punch out. Please refresh your dashboard.' });
        }

        const companyId = attendance.company;
        if (!companyId) {
            return res.status(400).json({ message: 'Shift has no company associated.' });
        }

        const compDoc = await Company.findById(companyId);
        const photoUploadCount = compDoc?.driverAppSettings?.photoUploadCount ?? 3;
        if (photoUploadCount >= 3) {
            if (!selfie || !kmPhoto || !carSelfie) {
                return res.status(400).json({ message: 'Selfie, KM photo, and Car selfie are mandatory' });
            }
        } else if (photoUploadCount === 2) {
            if (!selfie || !kmPhoto) {
                return res.status(400).json({ message: 'Selfie and KM photo are mandatory' });
            }
        } else if (photoUploadCount === 1) {
            if (!kmPhoto) {
                return res.status(400).json({ message: 'KM photo is mandatory' });
            }
        }

        console.log(`[PunchOut] Found active shift ${attendance._id} (Started: ${attendance.date}) for driver ${req.user.name}`);

        // Calculate Dynamic Report Fields from Old UI Inputs

        // 1. Toll / Parking (Sum of all inputs or single input)
        let calculatedParkingTotal = 0;
        if (parkingPaid === 'true') {
            let pAmounts = parkingAmounts;
            if (!Array.isArray(pAmounts)) pAmounts = pAmounts ? [pAmounts] : [];
            calculatedParkingTotal = pAmounts.reduce((sum, val) => sum + (Number(val) || 0), 0);
        }

        // 2. Allowances (TA, Night Stay)
        const driver = await User.findById(req.user._id);
        let calcTA = 0;
        let calcNight = 0;
        if (outsideTripOccurred === 'true' && outsideTripType) {
            // Handle comma-separated values (e.g "Same Day,Night Stay")
            const types = outsideTripType.split(',').map(t => t.trim().toLowerCase());

            if (types.some(t => t.includes('same day') || t.includes('ta') || t.includes('return'))) {
                calcTA = driver.sameDayReturnBonus || 100;
            }
            if (types.some(t => t.includes('night') || t.includes('stay'))) {
                calcNight = driver.nightStayBonus || 0;
            }
        }

        attendance.punchOut = {
            km: Number(km),
            selfie: selfie,
            kmPhoto: kmPhoto,
            carSelfie: carSelfie,
            time: new Date(),
            location: { latitude, longitude, address },
            remarks: remarks || '',

            // Calculated/Received fields for Report
            tollParkingAmount: calculatedParkingTotal,
            allowanceTA: calcTA,
            nightStayAmount: calcNight,
            specialPay: 0,
            specialPayRemark: '',
            otherRemarks: otherRemarks || ''
        };

        // Fuel logic (Multiple entries)
        let fuelData = attendance.fuel?.entries || [];
        // totalFuelAmount should be the sum of previously approved entries
        let totalFuelAmount = fuelData.reduce((sum, e) => sum + (e.amount || 0), 0);

        if (fuelFilled === 'true') {
            const fuelSlips = req.files?.['fuelSlips'] || [];
            let amounts = fuelAmounts;
            let kms = fuelKMs;
            let fTypes = fuelTypes;
            let fSources = fuelPaymentSources;

            if (!Array.isArray(amounts)) amounts = amounts ? [amounts] : [];
            if (!Array.isArray(kms)) kms = kms ? [kms] : [];
            if (!Array.isArray(fTypes)) fTypes = fTypes ? [fTypes] : [];
            if (!Array.isArray(fSources)) fSources = fSources ? [fSources] : [];

            // Loop over amounts instead of slips to ensure data is captured
            amounts.forEach((amt, index) => {
                const amount = Number(amt) || 0;
                totalFuelAmount += amount;

                // Try to find matching slip, if any
                const slip = fuelSlips[index];

                fuelData.push({
                    amount: amount,
                    km: Number(kms[index]) || 0,
                    slipPhoto: slip ? slip.path : null,
                    slipPhoto: slip ? slip.path : null,
                    fuelType: fTypes[index] || 'Diesel',
                    paymentSource: fSources[index] || 'Office'
                });
            });
        }

        attendance.fuel = {
            filled: fuelData.length > 0,
            amount: totalFuelAmount,
            entries: fuelData,
            km: fuelData.length > 0 ? fuelData[0].km : 0, // Legacy fallback
            slipPhoto: fuelData.length > 0 ? fuelData[0].slipPhoto : null // Legacy fallback
        };

        // Parking logic (Moved to Pending Expenses for Admin Approval)
        if (parkingPaid === 'true') {
            const parkingSlips = req.files?.['parkingSlips'] || [];
            let amounts = parkingAmounts;
            if (!Array.isArray(amounts)) {
                amounts = amounts ? [amounts] : [];
            }

            // Loop over slips/amounts and add to PENDING expenses
            if (amounts.length === 0 && parkingSlips.length > 0) {
                parkingSlips.forEach((slip) => {
                    attendance.pendingExpenses.push({
                        type: 'parking',
                        amount: 0,
                        slipPhoto: slip ? slip.path : null,
                        status: 'pending',
                        paymentSource: 'Office'
                    });
                });
            } else {
                amounts.forEach((amt, index) => {
                    const amount = Number(amt) || 0;
                    const slip = parkingSlips[index];

                    attendance.pendingExpenses.push({
                        type: 'parking',
                        amount: amount,
                        slipPhoto: slip ? slip.path : null,
                        status: 'pending',
                        paymentSource: 'Office'
                    });
                });
            }
        }

        // attendance.parking = parkingData; // REMOVED: Do not auto-approve
        // attendance.punchOut.tollParkingAmount = length > 0... // REMOVED: Should be calculated from approved only
        attendance.punchOut.tollParkingAmount = 0; // Reset or keep 0 until approved logic handles it (or separate toll)

        const tripTypes = (outsideTripType || '').split(',');
        const allowanceTAAmount = tripTypes.includes('Same Day') ? (driver.sameDayReturnBonus !== undefined ? driver.sameDayReturnBonus : 100) : 0;
        const nightStayAmount = tripTypes.includes('Night Stay') ? (driver.nightStayBonus !== undefined ? driver.nightStayBonus : 0) : 0;

        attendance.punchOut.allowanceTA = 0;
        attendance.punchOut.nightStayAmount = 0;

        attendance.outsideTrip = {
            occurred: outsideTripOccurred === 'true',
            tripType: outsideTripType || null,
            bonusAmount: 0
        };

        if (!attendance.pendingExpenses) attendance.pendingExpenses = [];
        
        const existingExpTypes = new Set(
            (attendance.pendingExpenses || [])
                .filter(e => e.status !== 'rejected')
                .map(e => e.type)
        );

        if (allowanceTAAmount > 0 && !existingExpTypes.has('allowance_ta')) {
            attendance.pendingExpenses.push({
                type: 'allowance_ta',
                amount: allowanceTAAmount,
                status: 'pending',
                date: attendance.date,
                dutyDate: attendance.date,
                createdAt: new Date()
            });
        }
        
        if (nightStayAmount > 0 && !existingExpTypes.has('allowance_night')) {
            attendance.pendingExpenses.push({
                type: 'allowance_night',
                amount: nightStayAmount,
                status: 'pending',
                date: attendance.date,
                dutyDate: attendance.date,
                createdAt: new Date()
            });
        }

        // Calculate Total KM
        const totalKM = Number(km) - attendance.punchIn.km;
        if (totalKM < 0) {
            return res.status(400).json({ message: 'Punch out KM cannot be less than punch in KM' });
        }

        attendance.totalKM = totalKM;
        attendance.status = 'completed';
        attendance.dutyCount = 1; // Force 1 duty for now to solve 'five options' issue

        await attendance.save();

        // --- NEW: Automatically create an Advance record for the daily wage ---
        // REMOVED: This was causing salary to be treated as a debt (Advance).
        // Salary should only be calculated in the Ledger, not stored as an Advance.
        // --- End of NEW logic ---

        // Mark user status completed (Shows Working Closed screen)
        driver.tripStatus = 'completed';
        await driver.save();

        // Release vehicle
        if (attendance.vehicle) {
            const vehicle = await Vehicle.findById(attendance.vehicle);
            if (vehicle) {
                vehicle.currentDriver = null;
                if (Number(km) > (vehicle.lastOdometer || 0)) {
                    vehicle.lastOdometer = Number(km);
                }
                await vehicle.save();
            }
        }

        DASHBOARD_CACHE.clear(); // Critical: Ensure active fleet count decreases immediately

        res.json({ message: 'Punched out successfully', attendance });
    } catch (error) {
        console.error("PunchOut Error:", error);
        res.status(500).json({ message: 'Server error processing punch out', error: error.message });
    }
};

const requestNewTrip = async (req, res) => {
    try {
        const driver = await User.findById(req.user._id);
        driver.tripStatus = 'approved'; // Auto-approve
        await driver.save();
        res.json({ message: 'Ready for new trip', tripStatus: 'approved' });
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
};

// @desc    Add expense (Fuel/Parking) during shift
// @route   POST /api/driver/add-expense
// @access  Private/Driver
const addExpense = async (req, res) => {
    try {
        const { types, amounts, kms, fuelTypes, fuelQuantities, fuelRates, paymentSources } = req.body;
        const files = req.files || [];

        const attendance = await Attendance.findOne({ driver: req.user._id, status: 'incomplete' });
        if (!attendance) {
            return res.status(400).json({ message: 'No active shift found to add expense' });
        }

        const companyId = attendance.company;
        if (!companyId) {
            return res.status(400).json({ message: "Unauthorized addition of expense: No company context found on shift." });
        }

        let typesArr = types;
        let amountsArr = amounts;
        let kmsArr = kms;
        let fuelsT = fuelTypes;
        let quantitiesArr = fuelQuantities;
        let ratesArr = fuelRates;
        let sourcesArr = paymentSources;

        if (!Array.isArray(typesArr)) typesArr = typesArr ? [typesArr] : [];

        console.log('--- Add Expense Debug ---');
        console.log('Files:', files.map(f => ({ field: f.fieldname, name: f.originalname, path: f.path })));
        console.log('Body:', { types: typesArr, amounts: amountsArr });
        if (!Array.isArray(amountsArr)) amountsArr = amountsArr ? [amountsArr] : [];
        if (!Array.isArray(kmsArr)) kmsArr = kmsArr ? [kmsArr] : [];
        if (!Array.isArray(fuelsT)) fuelsT = fuelsT ? [fuelsT] : [];
        if (!Array.isArray(quantitiesArr)) quantitiesArr = quantitiesArr ? [quantitiesArr] : [];
        if (!Array.isArray(ratesArr)) ratesArr = ratesArr ? [ratesArr] : [];
        if (!Array.isArray(sourcesArr)) sourcesArr = sourcesArr ? [sourcesArr] : [];

        typesArr.forEach((type, index) => {
            if (type === 'special_pay') return; // Ignore any special_pay attempts from driver side
            const fieldName = `slip_${index}`;
            let file = files.find(f => f.fieldname === fieldName);

            // Fallback 1: Check for 'slip' or 'image' if single entry
            if (!file && typesArr.length === 1 && files.length > 0) {
                file = files.find(f => f.fieldname === 'slip' || f.fieldname === 'image' || f.fieldname === 'file' || f.fieldname === 'photo');
                if (!file && files.length === 1) file = files[0];
            }

            // Fallback 2: Check for array uploads (fuelSlips / parkingSlips)
            if (!file) {
                if (type === 'fuel') {
                    const fuelFiles = files.filter(f => f.fieldname === 'fuelSlips');
                    const fuelIndex = typesArr.slice(0, index).filter(t => t === 'fuel').length;
                    file = fuelFiles[fuelIndex];
                } else if (type === 'parking') {
                    const parkingFiles = files.filter(f => f.fieldname === 'parkingSlips');
                    const parkingIndex = typesArr.slice(0, index).filter(t => t === 'parking').length;
                    file = parkingFiles[parkingIndex];
                }
            }

            attendance.pendingExpenses.push({
                type,
                fuelType: (['fuel', 'other', 'wash', 'puncture', 'tissue', 'water'].includes(type)) ? (fuelsT[index] || (type === 'fuel' ? 'Diesel' : (type === 'wash' ? 'Wash' : (type === 'puncture' ? 'Puncture' : (type === 'tissue' ? 'Tissue' : (type === 'water' ? 'Water' : 'Other')))))) : null,
                amount: Number(amountsArr[index]),
                quantity: type === 'fuel' ? (Number(quantitiesArr[index]) || 0) : 0,
                rate: type === 'fuel' ? (Number(ratesArr[index]) || 0) : 0,
                km: Number(kmsArr[index]) || 0,
                slipPhoto: file ? file.path : null, // Slip is now optional
                paymentSource: sourcesArr[index] || 'Office',
                status: 'pending'
            });
        });

        await attendance.save();
        DASHBOARD_CACHE.clear(); // Ensure expenses reflect in live feed stats

        // Update vehicle lastOdometer if any KM provided in expenses
        if (kmsArr && kmsArr.length > 0) {
            const maxKM = Math.max(...kmsArr.map(k => Number(k) || 0));
            if (maxKM > 0) {
                const vehicle = await Vehicle.findById(attendance.vehicle);
                if (vehicle && maxKM > (vehicle.lastOdometer || 0)) {
                    vehicle.lastOdometer = maxKM;
                    await vehicle.save();
                }
            }
        }

        res.status(201).json({ message: 'Expenses submitted for approval', attendance });
    } catch (error) {
        console.error("AddExpense Error:", error);
        res.status(500).json({ message: 'Server error processing expense', error: error.message });
    }
};

// @desc    Get driver duty history, salary and advances
// @route   GET /api/driver/ledger?month=2&year=2026
// @access  Private/Driver
const getDriverLedger = async (req, res) => {
    try {
        const driverId = req.user._id;
        const { month, year } = req.query;

        // Build date filter using Luxon for consistent Asia/Kolkata boundaries
        let dateFilter = {};
        let startJS, endJS, startStr, endStr;
        if (month && year) {
            const startOfMonth = DateTime.fromObject({ year: parseInt(year), month: parseInt(month), day: 1 }, { zone: 'Asia/Kolkata' }).startOf('month');
            const endOfMonth = startOfMonth.endOf('month');
            
            startJS = startOfMonth.toJSDate();
            endJS = endOfMonth.toJSDate();
            startStr = startOfMonth.toFormat('yyyy-MM-dd');
            endStr = endOfMonth.toFormat('yyyy-MM-dd');
            
            dateFilter = { date: { $gte: startStr, $lte: endStr } };
        }

        // 1. Fetch attendance (completed and incomplete)
        const attendance = await Attendance.find({
            driver: driverId,
            company: req.user.company?._id || req.user.company, // SAFETY: Filter by company
            status: { $in: ['completed', 'incomplete'] },
            $or: [
                { date: { $gte: startStr, $lte: endStr } },
                {
                    date: { $exists: false },
                    'punchIn.time': { $gte: startJS, $lte: endJS }
                }
            ]
        }).populate('vehicle', 'carNumber').sort({ date: -1 });
        
        const driver = await User.findById(driverId).select('name mobile sameDayReturnBonus nightStayBonus overtime');

        // 2. Fetch advances (filtered by month if provided)
        const advanceFilter = {
            driver: driverId,
            remark: { $not: /Auto Generated|Daily Salary|Manual Duty Salary|Freelancer Daily Salary/ }
        };
        if (month && year) {
            const m = parseInt(month, 10);
            const y = parseInt(year, 10);
            advanceFilter.$or = [
                { month: m, year: y },
                {
                    $and: [
                        { $or: [{ month: { $exists: false } }, { month: null }] },
                        { date: { $gte: startJS, $lte: endJS } }
                    ]
                }
            ];
        } else if (startJS && endJS) {
            advanceFilter.date = { $gte: startJS, $lte: endJS };
        }
        const advances = await Advance.find(advanceFilter).sort({ date: -1 });

        // 3. Fetch approved Parking entries (filtered by month if provided)
        const parkingFilter = {
            $or: [
                { driverId: driverId },
                { 
                    driver: { $regex: new RegExp(`^${req.user.name}$`, 'i') },
                    $or: [
                        { driverId: { $exists: false } },
                        { driverId: null }
                    ]
                }
            ],
            serviceType: { $ne: 'car_service' },
            isReimbursable: { $ne: false }
        };
        if (startJS && endJS) {
            parkingFilter.date = { $gte: startJS, $lte: endJS };
        }
        const parkingEntries = await Parking.find(parkingFilter).populate('vehicle', 'carNumber').sort({ date: -1 });

        console.log(`[DEBUG] Driver Ledger: ID=${driverId}, Month=${month || 'all'}, Year=${year || 'all'}`);
        console.log(`[DEBUG] Found ${attendance.length} attendance records`);
        console.log(`[DEBUG] Found ${parkingEntries.length} admin parking entries`);

        // 4. Fetch Loans
        const loans = await Loan.find({
            driver: driverId,
            status: { $ne: 'Cancelled' }
        }).sort({ startDate: 1 });

        // 5. Fetch Special Pay (Allowances from Admin side)
        const allowanceFilter = {
            driver: driverId,
            company: req.user.company
        };
        if (startJS && endJS) {
            allowanceFilter.date = { $gte: startJS, $lte: endJS };
        }
        const allowances = await Allowance.find(allowanceFilter).sort({ date: -1 });

        // Calculate Summary
        let totalEarned = 0;
        let workingDays = 0;

        const ledgerMap = new Map();
        const attendanceDatesUsedForParking = new Set();

        // 1. Process Attendance
        attendance.forEach(att => {
            const dateKey = att.date; // YYYY-MM-DD
            const wage = Number(att.dailyWage) || 0;
            
            let sameDayReturn = (Number(att.punchOut?.allowanceTA) || 0);
            let nightStay = (Number(att.punchOut?.nightStayAmount) || 0);
            let specialPay = (Number(att.punchOut?.specialPay) || 0);
            
            // Add approved Special Pay from mid-trip logs (pendingExpenses)
            const midTripSpecialPay = (att.pendingExpenses || [])
                .filter(e => e.type === 'special_pay' && e.status === 'approved')
                .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
            specialPay += midTripSpecialPay;

            // 🕒 OVERTIME CALCULATION
            let otAmount = 0;
            if (driver.overtime?.enabled && att.punchIn?.time && att.punchOut?.time) {
                const durationMs = new Date(att.punchOut.time).getTime() - new Date(att.punchIn.time).getTime();
                const totalHours = durationMs / (1000 * 60 * 60);
                const otHours = Math.max(0, totalHours - (Number(driver.overtime.thresholdHours) || 9));
                otAmount = Math.round(otHours * (Number(driver.overtime.ratePerHour) || 0));
            }

            let otherBonuses = 0;
            
            if (att.outsideTrip && att.outsideTrip.bonusAmount !== undefined && att.outsideTrip.bonusAmount > 0) {
                // Total bonus is bonusAmount, extra is (bonusAmount - TA - Night)
                otherBonuses = Math.max(0, (Number(att.outsideTrip?.bonusAmount) || 0) - sameDayReturn - nightStay);
            }
            const bonuses = sameDayReturn + nightStay + specialPay + otherBonuses + otAmount;

            // External Parking logic (only once per day)
            let finalParkingForDay = 0;
            if (!attendanceDatesUsedForParking.has(dateKey)) {
                finalParkingForDay = parkingEntries
                    .filter(p => DateTime.fromJSDate(p.date).setZone('Asia/Kolkata').toFormat('yyyy-MM-dd') === dateKey)
                    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
                attendanceDatesUsedForParking.add(dateKey);
            }

            if (ledgerMap.has(dateKey)) {
                const existing = ledgerMap.get(dateKey);
                // Aggregation: If multiple shifts, append vehicle, sum KM
                if (att.vehicle?.carNumber && !existing.vehicle.includes(att.vehicle.carNumber)) {
                    existing.vehicle += `, ${att.vehicle.carNumber}`;
                }
                existing.totalKM += (att.totalKM || 0);
                
                // Aggregation: Use MAX wage and MAX bonus for the day 
                if (wage > existing.dailyWage) existing.dailyWage = wage;
                if (sameDayReturn > (existing.sameDayReturn || 0)) existing.sameDayReturn = sameDayReturn;
                if (nightStay > (existing.nightStay || 0)) existing.nightStay = nightStay;
                if (specialPay > (existing.specialPay || 0)) existing.specialPay = specialPay;
                if (otherBonuses > (existing.otherBonuses || 0)) existing.otherBonuses = otherBonuses;
                if (bonuses > existing.bonuses) existing.bonuses = bonuses;
                // Note: parking is already the daily total from external collection
            } else {
                workingDays += 1;
                ledgerMap.set(dateKey, {
                    _id: att._id,
                    date: att.date,
                    vehicle: att.vehicle?.carNumber || 'N/A',
                    dailyWage: wage,
                    sameDayReturn: sameDayReturn,
                    nightStay: nightStay,
                    specialPay: specialPay,
                    specialPayRemark: att.punchOut?.specialPayRemark || '',
                    otherBonuses: otherBonuses,
                    otAmount: otAmount,
                    bonuses: bonuses,
                    parking: finalParkingForDay,
                    totalKM: att.totalKM || 0,
                    status: att.status,
                    type: 'duty'
                });
            }
        });

        // 2. Add Standalone parking entries
        const attendanceDates = new Set(attendance.map(a => a.date));
        parkingEntries.forEach(p => {
            const pDateKey = DateTime.fromJSDate(p.date).setZone('Asia/Kolkata').toFormat('yyyy-MM-dd');
            if (!attendanceDates.has(pDateKey)) {
                const amount = Number(p.amount) || 0;
                if (ledgerMap.has(pDateKey)) {
                    ledgerMap.get(pDateKey).parking += amount;
                } else {
                    ledgerMap.set(pDateKey, {
                        _id: p._id,
                        date: pDateKey,
                        vehicle: p.vehicle?.carNumber || 'N/A',
                        dailyWage: 0,
                        bonuses: 0,
                        parking: amount,
                        totalKM: 0,
                        status: 'Approved',
                        type: 'duty'
                    });
                }
            }
        });

        // Final Calculation (Post-Aggregation)
        totalEarned = 0;
        ledgerMap.forEach(entry => {
            totalEarned += (entry.dailyWage + entry.bonuses + entry.parking);
        });

        // Add special payouts/allowances from Admin
        const totalAllowances = allowances.reduce((sum, a) => sum + (a.amount || 0), 0);
        totalEarned += totalAllowances;

        // Convert Map back to Array and Sort
        const combinedHistory = Array.from(ledgerMap.values()).sort((a, b) => {
            return new Date(b.date) - new Date(a.date);
        });

        const totalAdvances = advances.reduce((sum, adv) => sum + (adv.amount || 0), 0);
        const totalRecovered = advances.reduce((sum, adv) => sum + (adv.recoveredAmount || 0), 0);
        const pendingAdvance = totalAdvances - totalRecovered;

        let totalEMI = 0;
        if (month && year) {
            const selM = parseInt(month);
            const selY = parseInt(year);
            const currentPeriod = DateTime.fromObject({ year: selY, month: selM, day: 1 }, { zone: 'Asia/Kolkata' }).startOf('month');

            loans.forEach(loan => {
                if (loan.status === 'Active' && loan.startDate && loan.remainingAmount > 0) {
                    const loanStart = DateTime.fromJSDate(loan.startDate).setZone('Asia/Kolkata').startOf('month');
                    const diff = currentPeriod.diff(loanStart, 'months').months;
                    const monthsSinceStart = Math.floor(diff + 0.05);
                    const tenure = parseInt(loan.tenureMonths, 10) || (loan.monthlyEMI > 0 ? Math.round(loan.totalAmount / loan.monthlyEMI) : 1);
                    
                    if (monthsSinceStart >= 0 && monthsSinceStart < tenure) {
                        const repayment = (loan.repayments || []).find(r => r.month === selM && r.year === selY);
                        totalEMI += repayment ? (Number(repayment.amount) || 0) : (Number(loan.monthlyEMI) || 0);
                    }
                }
            });
        }

        res.json({
            summary: {
                totalEarned,
                workingDays,
                totalAdvances,
                totalRecovered,
                pendingAdvance,
                totalEMI,
                totalAllowances,
                netPayable: totalEarned - pendingAdvance - totalEMI
            },
            history: combinedHistory,
            advances: advances.map(adv => ({
                _id: adv._id,
                amount: adv.amount,
                date: adv.date,
                recovered: adv.recoveredAmount,
                status: adv.status,
                remark: adv.remark
            })),
            loans: loans || [],
            allowances: allowances
        });
    } catch (error) {
        console.error("Ledger Error:", error);
        res.status(500).json({ message: 'Server error fetching ledger', error: error.message });
    }
};

// @desc    Update Driver Password
// @route   PUT /api/driver/update-password
// @access  Private/Driver
const updatePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        const user = await User.findById(req.user._id);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        const isMatch = await user.matchPassword(oldPassword);
        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid current password' });
        }

        user.password = newPassword;
        await user.save();

        res.json({ message: 'Password updated successfully' });
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
};

module.exports = {
    getDriverDashboard,
    punchIn,
    punchOut,
    requestNewTrip,
    addExpense,
    getDriverLedger,
    updatePassword
};


// @desc    Record tire air check for assigned vehicle
// @route   POST /api/driver/vehicle/air-check
// @access  Private/Driver
const recordAirCheck = async (req, res) => {
    try {
        const driver = await User.findById(req.user._id).populate("assignedVehicle");
        
        // Find which vehicle the driver is actually driving right now
        const activePunch = await Attendance.findOne({ driver: req.user._id, status: 'incomplete' });
        
        let vehicleIdToUpdate = null;
        if (activePunch && activePunch.vehicle) {
            vehicleIdToUpdate = activePunch.vehicle;
        } else if (driver && driver.assignedVehicle) {
            vehicleIdToUpdate = driver.assignedVehicle._id;
        }

        if (!vehicleIdToUpdate) {
            return res.status(400).json({ message: "No active vehicle found. Please punch in first." });
        }

        const vehicle = await Vehicle.findById(vehicleIdToUpdate);
        if (!vehicle) {
            return res.status(404).json({ message: "Vehicle not found" });
        }

        vehicle.lastAirCheckDate = new Date();
        vehicle.lastAirCheckedBy = req.user._id;
        await vehicle.save();

        // Clear dashboard cache so the Admin sees the alert disappear instantly
        DASHBOARD_CACHE.clear();

        res.status(200).json({ success: true, message: "Air check recorded successfully" });
    } catch (error) {
        console.error('AirCheck error:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// @desc    Get upcoming assigned rides for driver
// @route   GET /api/driver/upcoming-rides
// @access  Private/Driver
const getDriverUpcomingRides = async (req, res) => {
    try {
        const driver = await User.findById(req.user._id);
        const companyId = driver.company?._id || driver.company;
        const rides = await fetchDriverAssignedDuties(req.user._id, companyId, req.query);
        res.json({
            success: true,
            count: rides.length,
            rides
        });
    } catch (err) {
        console.error('getDriverUpcomingRides error:', err);
        res.status(500).json({ message: 'Failed to fetch upcoming rides', error: err.message });
    }
};

// Helper: verify that a DRSDuty belongs to the logged-in driver and company
const verifyDriverOwnsDuty = (duty, reqUser, driverDoc) => {
    const companyId = reqUser.company?._id || reqUser.company;
    if (!duty || String(duty.company) !== String(companyId)) return false;
    if (duty.driver && String(duty.driver) === String(reqUser._id)) return true;
    const dName = (driverDoc?.name || reqUser.name || '').trim().toLowerCase();
    if (dName && duty.customDriverName && duty.customDriverName.trim().toLowerCase() === dName) return true;
    return false;
};

// @desc    Get driver duty slips (active, upcoming, and closed for selected month)
// @route   GET /api/driver/duty-slips
// @access  Private/Driver
const getDriverDutySlips = async (req, res) => {
    try {
        const driver = await User.findById(req.user._id);
        const companyId = driver.company?._id || driver.company;
        const slips = await fetchDriverAssignedDuties(req.user._id, companyId, {
            ...req.query,
            mode: 'duty-slips'
        });
        res.json({
            success: true,
            count: slips.length,
            dutySlips: slips
        });
    } catch (err) {
        console.error('getDriverDutySlips error:', err);
        res.status(500).json({ message: 'Failed to fetch duty slips', error: err.message });
    }
};

// @desc    Open a ride duty slip (Opening KM + KM Meter Photo + GPS & Timestamp)
// @route   POST /api/driver/duty-slip/:dutyId/open
// @access  Private/Driver
const openDutySlip = async (req, res) => {
    try {
        const { dutyId } = req.params;
        const { openingKm, latitude, longitude, address, driverRemarks } = req.body;

        const driver = await User.findById(req.user._id);
        const duty = await DRSDuty.findById(dutyId);
        if (!duty) {
            return res.status(404).json({ message: 'Assigned duty not found' });
        }
        if (!verifyDriverOwnsDuty(duty, req.user, driver)) {
            return res.status(403).json({ message: 'You are not authorized for this duty slip' });
        }
        if (duty.dutySlip?.status === 'Closed') {
            return res.status(400).json({ message: 'This duty slip is already closed and signed by guest.' });
        }

        const kmPhotoUrl = req.files?.['kmPhoto']?.[0]?.path || '';
        const parsedKm = Number(openingKm);
        if (openingKm === undefined || openingKm === '' || Number.isNaN(parsedKm) || parsedKm < 0) {
            return res.status(400).json({ message: 'Valid Opening KM reading is required' });
        }
        if (!kmPhotoUrl) {
            return res.status(400).json({ message: 'Opening KM odometer photo is mandatory to open ride' });
        }

        const dutyDateIST = duty.date
            ? DateTime.fromJSDate(new Date(duty.date)).setZone('Asia/Kolkata').toFormat('ddLL')
            : getTodayIST().replace(/-/g, '').slice(4);
        const generatedSlipNo = duty.dutySlip?.slipNumber || `DS-${dutyDateIST}-${String(duty._id).slice(-4).toUpperCase()}`;

        duty.dutySlip = {
            ...(duty.dutySlip?.toObject ? duty.dutySlip.toObject() : (duty.dutySlip || {})),
            slipNumber: generatedSlipNo,
            status: 'Opened',
            openingKm: parsedKm,
            openingKmPhoto: kmPhotoUrl,
            openedAt: new Date(),
            openLocation: {
                latitude: Number(latitude) || 0,
                longitude: Number(longitude) || 0,
                address: address || ''
            },
            driverRemarks: driverRemarks !== undefined ? String(driverRemarks) : (duty.dutySlip?.driverRemarks || '')
        };

        if (duty.status !== 'Completed') {
            duty.status = 'Ongoing';
        }
        duty.km = `${parsedKm} KM (Open)`;
        await duty.save();

        // Keep Vehicle lastOdometer synced when higher
        if (duty.vehicle && parsedKm > 0) {
            const veh = await Vehicle.findById(duty.vehicle);
            if (veh && parsedKm > (veh.lastOdometer || 0)) {
                veh.lastOdometer = parsedKm;
                await veh.save();
            }
        }

        DASHBOARD_CACHE.clear();
        res.json({
            success: true,
            message: 'Ride opened cleanly with Opening KM & photo',
            dutySlip: duty.dutySlip,
            dutyId: duty._id
        });
    } catch (err) {
        console.error('openDutySlip error:', err);
        res.status(500).json({ message: 'Failed to open duty slip', error: err.message });
    }
};

// @desc    Close a ride duty slip (Closing KM + KM Photo + Guest Digital Signature + Extras)
// @route   POST /api/driver/duty-slip/:dutyId/close
// @access  Private/Driver
const closeDutySlip = async (req, res) => {
    try {
        const { dutyId } = req.params;
        const {
            closingKm, openingKm, signedByName, guestRating,
            tollAmount, parkingAmount, otherCharges, cashCollected,
            driverRemarks, latitude, longitude, address
        } = req.body;

        const driver = await User.findById(req.user._id);
        const duty = await DRSDuty.findById(dutyId);
        if (!duty) {
            return res.status(404).json({ message: 'Assigned duty not found' });
        }
        if (!verifyDriverOwnsDuty(duty, req.user, driver)) {
            return res.status(403).json({ message: 'You are not authorized for this duty slip' });
        }
        if (duty.dutySlip?.status === 'Closed') {
            return res.status(400).json({ message: 'This duty slip is already closed and signed.' });
        }

        const existingOpenKm = duty.dutySlip?.openingKm;
        const effectiveOpenKm = (existingOpenKm !== null && existingOpenKm !== undefined)
            ? Number(existingOpenKm)
            : (openingKm !== undefined && openingKm !== '' ? Number(openingKm) : null);

        if (duty.dutySlip?.status !== 'Opened' && effectiveOpenKm === null) {
            return res.status(400).json({ message: 'Please open the ride first with Opening KM photo before closing.' });
        }

        const parsedCloseKm = Number(closingKm);
        if (closingKm === undefined || closingKm === '' || Number.isNaN(parsedCloseKm) || parsedCloseKm < 0) {
            return res.status(400).json({ message: 'Valid Closing KM reading is required' });
        }
        if (effectiveOpenKm !== null && parsedCloseKm < effectiveOpenKm) {
            return res.status(400).json({
                message: `Closing KM (${parsedCloseKm}) cannot be less than Opening KM (${effectiveOpenKm})`
            });
        }

        const kmPhotoUrl = req.files?.['kmPhoto']?.[0]?.path || '';
        const guestSignatureUrl = req.files?.['guestSignature']?.[0]?.path || '';

        if (!kmPhotoUrl) {
            return res.status(400).json({ message: 'Closing KM odometer photo is mandatory to close ride' });
        }
        if (!guestSignatureUrl) {
            return res.status(400).json({ message: 'Guest digital signature is mandatory to close duty slip' });
        }

        const closedAt = new Date();
        const openedAt = duty.dutySlip?.openedAt ? new Date(duty.dutySlip.openedAt) : closedAt;
        const durationMinutes = Math.max(1, Math.round((closedAt.getTime() - openedAt.getTime()) / 60000));
        const totalKm = effectiveOpenKm !== null ? Math.max(0, parsedCloseKm - effectiveOpenKm) : 0;

        const dutyDateIST = duty.date
            ? DateTime.fromJSDate(new Date(duty.date)).setZone('Asia/Kolkata').toFormat('ddLL')
            : getTodayIST().replace(/-/g, '').slice(4);
        const slipNumber = duty.dutySlip?.slipNumber || `DS-${dutyDateIST}-${String(duty._id).slice(-4).toUpperCase()}`;

        const existingExtraKm = Math.max(0, Number(duty.dutySlip?.extraKm) || 0);
        const totalWithExtraKm = totalKm + existingExtraKm;

        duty.dutySlip = {
            ...(duty.dutySlip?.toObject ? duty.dutySlip.toObject() : (duty.dutySlip || {})),
            slipNumber,
            status: 'Closed',
            openingKm: effectiveOpenKm,
            openedAt,
            closingKm: parsedCloseKm,
            closingKmPhoto: kmPhotoUrl,
            closedAt,
            closeLocation: {
                latitude: Number(latitude) || 0,
                longitude: Number(longitude) || 0,
                address: address || ''
            },
            totalKm,
            extraKm: existingExtraKm,
            totalWithExtraKm,
            durationMinutes,
            guestSignatureUrl,
            signedByName: (signedByName || duty.clientName || 'Guest').trim(),
            guestRating: Math.min(5, Math.max(0, Number(guestRating) || 0)),
            tollAmount: Math.max(0, Number(tollAmount) || 0),
            parkingAmount: Math.max(0, Number(parkingAmount) || 0),
            otherCharges: Math.max(0, Number(otherCharges) || 0),
            cashCollected: Math.max(0, Number(cashCollected) || 0),
            driverRemarks: driverRemarks !== undefined ? String(driverRemarks) : (duty.dutySlip?.driverRemarks || '')
        };

        duty.status = 'Completed';
        duty.km = effectiveOpenKm !== null
            ? `${totalKm} KM (${effectiveOpenKm} → ${parsedCloseKm})`
            : `${parsedCloseKm} KM`;
        if (driverRemarks) {
            duty.driverNotes = String(driverRemarks);
        }
        await duty.save();

        // Sync Vehicle odometer
        if (duty.vehicle && parsedCloseKm > 0) {
            const veh = await Vehicle.findById(duty.vehicle);
            if (veh && parsedCloseKm > (veh.lastOdometer || 0)) {
                veh.lastOdometer = parsedCloseKm;
                await veh.save();
            }
        }

        DASHBOARD_CACHE.clear();
        res.json({
            success: true,
            message: 'Duty slip closed cleanly with Guest Digital Signature!',
            dutySlip: duty.dutySlip,
            dutyId: duty._id
        });
    } catch (err) {
        console.error('closeDutySlip error:', err);
        res.status(500).json({ message: 'Failed to close duty slip', error: err.message });
    }
};

module.exports.recordAirCheck = recordAirCheck;
module.exports.getDriverUpcomingRides = getDriverUpcomingRides;
module.exports.getDriverDutySlips = getDriverDutySlips;
module.exports.openDutySlip = openDutySlip;
module.exports.closeDutySlip = closeDutySlip;

