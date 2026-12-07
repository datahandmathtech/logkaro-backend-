const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const DRSDuty = require('../models/DRSDuty');
const Booking = require('../models/Booking');
const Client = require('../models/Client');
const LedgerEntry = require('../models/LedgerEntry');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const CashTransaction = require('../models/CashTransaction');
const Company = require('../models/Company');
const { removeFinancialTransaction } = require('../services/transactionSyncService');
const { getNextSequence, getNextClientCode, previewNextClientCode } = require('../models/Sequence');
const asyncHandler = require('express-async-handler');

// @desc    Preview next client code for a company
// @route   GET /api/leads/next-client-code/:companyId
// @access  Private/AdminOrExecutive
const getNextClientCodePreview = asyncHandler(async (req, res) => {
    const { date } = req.query;
    const code = await previewNextClientCode(req.params.companyId, date ? new Date(date) : new Date());
    res.json({ clientCode: code });
});

// Throttle map so Lead.updateMany runs at most once every 5 minutes per company in the background
const LAST_LEAD_AUTO_SYNC = new Map();
const LEAD_SYNC_INTERVAL_MS = 5 * 60 * 1000;

// @desc    Get all leads for a company
// @route   GET /api/leads/:companyId
// @access  Private/AdminOrExecutive
const getLeads = asyncHandler(async (req, res) => {
    const { status, search, month, salesPerson, source, fy, dateType } = req.query;
    const companyId = req.params.companyId;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Throttled non-blocking background maintenance for expired/cancelled leads
    const lastSync = LAST_LEAD_AUTO_SYNC.get(String(companyId)) || 0;
    if (Date.now() - lastSync > LEAD_SYNC_INTERVAL_MS) {
        LAST_LEAD_AUTO_SYNC.set(String(companyId), Date.now());
        const compFilter = mongoose.isValidObjectId(companyId)
            ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
            : String(companyId);

        // Self-heal: recover leads mistakenly marked as Lost due to the previous 10/35 cancellation glitch
        Lead.find({
            company: compFilter,
            notes: /Booking Cancelled: Customer Request \/ Tour Cancelled/i,
            clientCode: { $ne: '10/35' },
            leadId: { $ne: '10/35' },
            bookingId: { $in: [null, ''] }
        }).then(async (mistakenLeads) => {
            const now = new Date();
            now.setHours(0, 0, 0, 0);
            for (const ml of mistakenLeads) {
                const sDate = ml.travelStartDate ? new Date(ml.travelStartDate) : null;
                const eDate = ml.travelEndDate ? new Date(ml.travelEndDate) : (sDate ? new Date(sDate) : null);
                if (eDate) eDate.setHours(0, 0, 0, 0);

                const cleanedNotes = (ml.notes || '').replace(/Booking Cancelled: Customer Request \/ Tour Cancelled/gi, '').trim();

                if (!eDate || eDate >= now) {
                    const daysDiff = sDate ? Math.ceil((new Date(sDate) - now) / (1000 * 60 * 60 * 24)) : 999;
                    let restoredPriority = 'Warm';
                    if (daysDiff <= 3) restoredPriority = 'Hot';
                    else if (daysDiff <= 10) restoredPriority = 'Warm';
                    else restoredPriority = 'Cold';
                    if (ml.bookingReference === 'Travel Agent') restoredPriority = 'Travel Agent';
                    else if (ml.numberOfCars > 1) restoredPriority = 'Mixed Vehicle';

                    await Lead.updateOne(
                        { _id: ml._id },
                        {
                            $set: {
                                status: 'New',
                                priority: restoredPriority,
                                notes: cleanedNotes
                            }
                        }
                    );
                } else {
                    await Lead.updateOne(
                        { _id: ml._id },
                        { $set: { notes: cleanedNotes } }
                    );
                }
            }
        }).catch(err => console.error('Error recovering mistaken leads:', err));

        Promise.all([
            Lead.updateMany(
                {
                    company: compFilter,
                    status: { $nin: ['Confirmed', 'Completed', 'Converted', 'Lost'] },
                    bookingId: { $in: [null, ''] },
                    notes: { $not: /Restored from Lost|Reopened to Active/i },
                    $or: [
                        { status: 'Cancelled' },
                        { travelEndDate: { $lt: today } },
                        { travelEndDate: null, travelStartDate: { $lt: today } }
                    ]
                },
                {
                    $set: { status: 'Lost', priority: 'Lost' }
                }
            ),
            Lead.updateMany(
                {
                    company: compFilter,
                    status: 'Cancelled',
                    priority: { $ne: 'Lost' }
                },
                {
                    $set: { status: 'Lost', priority: 'Lost' }
                }
            )
        ]).catch(e => {
            console.error('Error auto-moving expired/cancelled leads to Lost:', e);
        });

        // Auto-heal/backfill any Confirmed Bookings (e.g. from Live DRS) missing a linked Lead document
        (async () => {
            try {
                const BookingModel = require('../models/Booking');
                const unlinkedBookings = await BookingModel.find({
                    company: compFilter,
                    lead: null,
                    bookingStatus: { $ne: 'Cancelled' }
                }).limit(30);

                for (const b of unlinkedBookings) {
                    try {
                        const code = b.bookingId || b.clientCode;
                        if (!code) continue;
                        let existingLead = await Lead.findOne({
                            company: b.company,
                            $or: [{ clientCode: code }, { bookingId: code }, { leadId: code }]
                        });
                        if (!existingLead) {
                            const totalRev = Number(b.totalAmount || b.packagePrice) || 0;
                            const advance = Number(b.advancePaid) || 0;
                            existingLead = await Lead.create({
                                leadId: code,
                                clientCode: code,
                                company: b.company,
                                client: b.client,
                                clientName: b.clientName || 'Guest (TBA)',
                                mobileNumber: b.mobileNumber || 'TBA',
                                salesPerson: b.salesPerson || 'Operations',
                                bookingReference: 'Direct',
                                source: b.source || 'Live DRS',
                                leadDate: b.bookingDate || b.travelStartDate || b.createdAt,
                                advanceDate: b.advanceDate || b.bookingDate || b.travelStartDate,
                                advancePayment: advance,
                                totalAmount: totalRev,
                                status: 'Confirmed',
                                priority: 'Hot',
                                bookingId: code,
                                bookingRef: b._id,
                                travelStartDate: b.travelStartDate || new Date(),
                                travelEndDate: b.travelEndDate || b.travelStartDate || new Date(),
                                carType: b.vehicleType || 'Sedan',
                                numberOfCars: b.numberOfCars || 1,
                                vehicleType: b.vehicleType || 'Sedan',
                                itinerary: b.itinerary || []
                            });
                        }
                        b.lead = existingLead._id;
                        await b.save();
                    } catch (bkgErr) {
                        console.error('Error auto-syncing Lead for booking:', bkgErr);
                    }
                }
            } catch (err) {
                console.error('Error checking unlinked bookings:', err);
            }
        })();
    }

    let query = { company: companyId };

    if (status && status !== 'All') {
        query.status = status;
    }

    if (source && source !== 'All') {
        query.source = source;
    }

    if (salesPerson && salesPerson !== 'All') {
        query.salesPerson = salesPerson;
    }

    if (search) {
        const term = search.trim();
        query.$or = [
            { clientName: { $regex: search, $options: 'i' } },
            { mobileNumber: { $regex: search, $options: 'i' } },
            { leadId: { $regex: search, $options: 'i' } },
            { clientCode: { $regex: search, $options: 'i' } },
            { source: { $regex: search, $options: 'i' } },
            { travelAgentName: { $regex: search, $options: 'i' } },
            { travelAgentMobile: { $regex: search, $options: 'i' } }
        ];

        // Ensure direct bookings (e.g. 11/32 created in Live DRS) are instantly found and linked
        try {
            const BookingModel = require('../models/Booking');
            const matchedBkg = await BookingModel.findOne({
                company: companyId,
                $or: [{ bookingId: term }, { clientCode: term }]
            });
            if (matchedBkg) {
                let matchedLead = await Lead.findOne({
                    company: companyId,
                    $or: [{ clientCode: term }, { bookingId: term }, { leadId: term }]
                });
                if (!matchedLead) {
                    const totalRev = Number(matchedBkg.totalAmount || matchedBkg.packagePrice) || 0;
                    const advance = Number(matchedBkg.advancePaid) || 0;
                    matchedLead = await Lead.create({
                        leadId: term,
                        clientCode: term,
                        company: matchedBkg.company,
                        client: matchedBkg.client,
                        clientName: matchedBkg.clientName || 'Guest (TBA)',
                        mobileNumber: matchedBkg.mobileNumber || 'TBA',
                        salesPerson: matchedBkg.salesPerson || 'Operations',
                        bookingReference: 'Direct',
                        source: matchedBkg.source || 'Live DRS',
                        leadDate: matchedBkg.bookingDate || matchedBkg.travelStartDate || matchedBkg.createdAt,
                        advanceDate: matchedBkg.advanceDate || matchedBkg.bookingDate || matchedBkg.travelStartDate,
                        advancePayment: advance,
                        totalAmount: totalRev,
                        status: 'Confirmed',
                        priority: 'Hot',
                        bookingId: term,
                        bookingRef: matchedBkg._id,
                        travelStartDate: matchedBkg.travelStartDate || new Date(),
                        travelEndDate: matchedBkg.travelEndDate || matchedBkg.travelStartDate || new Date(),
                        carType: matchedBkg.vehicleType || 'Sedan',
                        numberOfCars: matchedBkg.numberOfCars || 1,
                        vehicleType: matchedBkg.vehicleType || 'Sedan',
                        itinerary: matchedBkg.itinerary || []
                    });
                    matchedBkg.lead = matchedLead._id;
                    await matchedBkg.save();
                }
            }
        } catch (searchBkgErr) {
            console.error('Error auto-syncing Lead for searched booking code:', searchBkgErr);
        }
    }

    let leads = await Lead.find(query).sort({ createdAt: -1 }).lean();

    // Instant in-memory status normalization so expired/cancelled leads reflect as Lost without waiting for DB write
    const restoreRegex = /Restored from Lost|Reopened to Active/i;
    for (let i = 0; i < leads.length; i++) {
        const l = leads[i];

        // Recover any lead mistakenly marked as lost by the 10/35 cancellation glitch
        if (l.notes && /Booking Cancelled: Customer Request \/ Tour Cancelled/i.test(l.notes) && l.clientCode !== '10/35' && l.leadId !== '10/35' && !l.bookingId) {
            const startDate = l.travelStartDate ? new Date(l.travelStartDate) : null;
            const endDate = l.travelEndDate ? new Date(l.travelEndDate) : (startDate ? new Date(startDate) : null);
            if (endDate) endDate.setHours(0, 0, 0, 0);

            if (!endDate || endDate >= today) {
                l.status = 'New';
                const daysDiff = startDate ? Math.ceil((new Date(startDate) - today) / (1000 * 60 * 60 * 24)) : 999;
                if (daysDiff <= 3) l.priority = 'Hot';
                else if (daysDiff <= 10) l.priority = 'Warm';
                else l.priority = 'Cold';
                if (l.bookingReference === 'Travel Agent') l.priority = 'Travel Agent';
                else if (l.numberOfCars > 1) l.priority = 'Mixed Vehicle';
                l.notes = (l.notes || '').replace(/Booking Cancelled: Customer Request \/ Tour Cancelled/gi, '').trim();
            }
        }

        if (l.status === 'Cancelled' && l.priority !== 'Lost') {
            l.status = 'Lost';
            l.priority = 'Lost';
        } else if (l.status !== 'Confirmed' && l.status !== 'Lost' && !l.bookingId && !restoreRegex.test(l.notes || '')) {
            const startDate = l.travelStartDate ? new Date(l.travelStartDate) : null;
            const endDate = l.travelEndDate ? new Date(l.travelEndDate) : (startDate ? new Date(startDate) : null);
            if (endDate) endDate.setHours(0, 0, 0, 0);
            const isPassed = endDate && endDate < today;
            if (isPassed) {
                l.status = 'Lost';
                l.priority = 'Lost';
            }
        }
    }

    // If caller asked for a specific non-Lost status (e.g. New, Follow-up), filter out any lead that expired to Lost
    if (status && status !== 'All' && status !== 'Lost') {
        leads = leads.filter(l => l.status === status);
    }

    // Month filter (e.g. 'Apr', 'May', '04', '05')
    if (month && month !== 'All') {
        const MONTH_MAP = {
            'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12'
        };
        const mStr = MONTH_MAP[month] || month;

        leads = leads.filter(lead => {
            const isMatchMonth = (rawDate) => {
                if (!rawDate) return false;
                if (typeof rawDate === 'string' && rawDate.includes('-')) {
                    const parts = rawDate.split('T')[0].split('-');
                    if (parts.length >= 2) {
                        return parts[1] === mStr;
                    }
                }
                const d = new Date(rawDate);
                if (isNaN(d.getTime())) return false;
                const m = String(d.getMonth() + 1).padStart(2, '0');
                return m === mStr;
            };

            if (dateType === 'leadCreated') {
                return isMatchMonth(lead.leadDate || lead.createdAt);
            }

            // Strictly match the lead's Travel Month (fallback to leadDate/createdAt only if travelStartDate is missing)
            const targetDate = lead.travelStartDate || lead.leadDate || lead.createdAt;
            return isMatchMonth(targetDate);
        });
    }

    // Financial Year filter (e.g. 'FY 26-27', 'FY 27-28')
    if (fy && fy !== 'All FY') {
        leads = leads.filter(lead => {
            const travelDate = dateType === 'leadCreated'
                ? (lead.leadDate || lead.createdAt)
                : (lead.travelStartDate || lead.leadDate || lead.createdAt);
            if (!travelDate) return false;
            const d = new Date(travelDate);
            if (isNaN(d.getTime())) return false;
            // IST offset (+5.5 hours)
            const istDate = new Date(d.getTime() + (5.5 * 60 * 60 * 1000));
            const y = istDate.getUTCFullYear();
            const m = istDate.getUTCMonth();
            const startYear = m >= 3 ? y : y - 1;
            const endYear = startYear + 1;
            const leadFy = `FY ${String(startYear).slice(-2)}-${String(endYear).slice(-2)}`;
            return leadFy === fy;
        });
    }

    res.json(leads);
});

// @desc    Check duplicate phone number across leads and clients
// @route   GET /api/leads/check-phone/:companyId
// @access  Private/AdminOrExecutive
const checkDuplicatePhone = asyncHandler(async (req, res) => {
    const { phone } = req.query;
    if (!phone || phone.trim().length < 6) {
        return res.json({ exists: false, count: 0, history: [] });
    }

    const cleanPhone = phone.trim();
    const [existingLeads, existingBookings] = await Promise.all([
        Lead.find({
            company: req.params.companyId,
            mobileNumber: { $regex: cleanPhone }
        }).select('leadId clientName mobileNumber status travelStartDate totalAmount createdAt').sort({ createdAt: -1 }).limit(5).lean(),
        Booking.find({
            company: req.params.companyId,
            mobileNumber: { $regex: cleanPhone }
        }).select('bookingId clientName mobileNumber bookingStatus travelStartDate totalAmount').sort({ createdAt: -1 }).limit(5).lean()
    ]);

    const exists = existingLeads.length > 0 || existingBookings.length > 0;
    res.json({
        exists,
        count: existingLeads.length + existingBookings.length,
        leads: existingLeads,
        bookings: existingBookings
    });
});

// @desc    Get single lead
// @route   GET /api/leads/single/:id
// @access  Private/AdminOrExecutive
const getLeadById = asyncHandler(async (req, res) => {
    const lead = await Lead.findById(req.params.id).lean();
    if (!lead) {
        res.status(404);
        throw new Error('Lead not found');
    }
    res.json(lead);
});

// @desc    Create a new lead
// @route   POST /api/leads
// @access  Private/AdminOrExecutive
const createLead = asyncHandler(async (req, res) => {
    const {
        company, clientName, mobileNumber, alternateMobile, email, gstin,
        source, reference, salesPerson, leadDate, travelStartDate, travelEndDate,
        isBreakTour, excludedDates, activeDaysCount,
        carType, numberOfCars, itinerary, extraCharges, totalAmount, advanceDate, gstMode, gstRate, notes,
        specialRemarks, inclusions, bookingReference, travelAgent, travelAgentName, travelAgentMobile, priority
    } = req.body;

    const leadDateObj = leadDate ? new Date(leadDate) : new Date();
    const clientCode = await getNextClientCode(company, leadDateObj);
    const leadId = clientCode;

    // Handle Travel Agent defaults for guest details if not provided
    const isAgent = bookingReference === 'Travel Agent' || source === 'Agent';
    const finalBookingRef = isAgent ? 'Travel Agent' : (bookingReference || 'Direct');
    const finalClientName = clientName && clientName.trim() ? clientName.trim() : (isAgent ? (travelAgentName ? `${travelAgentName} (Guest)` : 'Guest (TBA)') : 'Guest (TBA)');
    const finalMobile = mobileNumber && mobileNumber.trim() ? mobileNumber.trim() : (isAgent ? (travelAgentMobile || 'TBA') : 'TBA');

    // Ensure itinerary items have proper default fields
    const formattedItinerary = (itinerary || []).map((day, idx) => ({
        dayNo: day.dayNo || (idx + 1),
        date: day.date,
        time: day.isApg ? 'APG' : (day.time || '09:00 AM'),
        isApg: !!day.isApg,
        pickupPoint: day.pickupPoint || '',
        duty: day.duty || day.route || day.description || '',
        description: day.duty || day.route || day.description || 'Standard Duty',
        vehicleType: day.vehicleType || carType || '',
        vehicleCount: Number(day.vehicleCount || day.quantity) || 1,
        rate: Number(day.rate) || 0,
        amount: Number(day.amount) || ((Number(day.rate) || 0) * (Number(day.vehicleCount || day.quantity) || 1)),
        estimatedKm: Number(day.estimatedKm) || 0,
        estimatedHours: Number(day.estimatedHours) || 0,
        inclusions: day.inclusions || '',
        exclusions: day.exclusions || '',
        specialNotes: day.specialNotes || ''
    }));

    const lead = await Lead.create({
        clientCode,
        leadId,
        company,
        bookingReference: finalBookingRef,
        travelAgent: travelAgent || null,
        travelAgentName: travelAgentName || '',
        travelAgentMobile: travelAgentMobile || '',
        clientName: finalClientName,
        mobileNumber: finalMobile,
        alternateMobile,
        email,
        gstin,
        source: source || 'Website',
        reference,
        salesPerson: salesPerson || (req.user ? req.user.name : ''),
        salesUser: req.user ? req.user._id : null,
        leadDate: leadDate || Date.now(),
        travelStartDate,
        travelEndDate,
        isBreakTour: Boolean(isBreakTour) || (Array.isArray(excludedDates) && excludedDates.length > 0),
        excludedDates: Array.isArray(excludedDates) ? excludedDates : [],
        activeDaysCount: Number(activeDaysCount) || 0,
        carType,
        numberOfCars: Number(numberOfCars) || 1,
        itinerary: formattedItinerary,
        extraCharges: extraCharges || [],
        totalAmount: Number(totalAmount) || 0,
        advanceDate: advanceDate || null,
        gstMode: gstMode || 'GST Inclusive',
        gstRate: Number(gstRate) || 5,
        priority: (() => {
            if (priority === 'Lost' || req.body.status === 'Lost' || req.body.status === 'Cancelled') return 'Lost';
            const now = new Date();
            now.setHours(0, 0, 0, 0);
            const end = travelEndDate ? new Date(travelEndDate) : (travelStartDate ? new Date(travelStartDate) : null);
            if (end) end.setHours(23, 59, 59, 999);
            if (end && end < now) return 'Lost';
            return priority || 'Unassigned';
        })(),
        status: (() => {
            if (priority === 'Lost' || req.body.status === 'Lost' || req.body.status === 'Cancelled') return 'Lost';
            const now = new Date();
            now.setHours(0, 0, 0, 0);
            const end = travelEndDate ? new Date(travelEndDate) : (travelStartDate ? new Date(travelStartDate) : null);
            if (end) end.setHours(23, 59, 59, 999);
            return (end && end < now) ? 'Lost' : 'New';
        })(),
        remarksHistory: (() => {
            if (priority === 'Lost' || req.body.status === 'Lost') return [];
            const now = new Date();
            now.setHours(0, 0, 0, 0);
            const end = travelEndDate ? new Date(travelEndDate) : (travelStartDate ? new Date(travelStartDate) : null);
            if (end) end.setHours(23, 59, 59, 999);
            return (end && end < now) ? [{ text: 'Tour date passed without confirmation (Auto-moved to Lost)', date: new Date() }] : [];
        })(),
        notes,
        specialRemarks: specialRemarks || '',
        vehicleMatrix: req.body.vehicleMatrix || {},
        vehicleMatrices: Array.isArray(req.body.vehicleMatrices) ? req.body.vehicleMatrices : [],
        inclusions: inclusions || {
            driverAllowance: true,
            nightAllowance: true,
            tollParking: true,
            gstIncluded: true,
            manualRemarks: ''
        }
    });

    res.status(201).json(lead);
});

// @desc    Update a lead
// @route   PUT /api/leads/single/:id
// @access  Private/AdminOrExecutive
const updateLead = asyncHandler(async (req, res) => {
    const lead = await Lead.findById(req.params.id);

    if (!lead) {
        res.status(404);
        throw new Error('Lead not found');
    }

    const isAlreadyConfirmed = lead.status === 'Confirmed' || lead.status === 'Converted' || Boolean(lead.bookingRef || lead.bookingId);

    // Clean empty strings for ObjectId fields to prevent CastError
    ['travelAgent', 'salesUser', 'bookingRef'].forEach(field => {
        if (field in req.body) {
            if (req.body[field] === '' || req.body[field] === 'null' || !req.body[field]) {
                req.body[field] = null;
            }
        }
    });

    // Preserve bookingRef / bookingId on already-confirmed leads so editing never severs booking linkage
    if (isAlreadyConfirmed) {
        if (!req.body.bookingRef && lead.bookingRef) {
            req.body.bookingRef = lead.bookingRef;
        }
        if (!req.body.bookingId && lead.bookingId) {
            req.body.bookingId = lead.bookingId;
        }
    }

    if (req.body.itinerary) {
        req.body.itinerary = req.body.itinerary.map((day, idx) => ({
            ...day,
            dayNo: Number(day.dayNo) || (idx + 1),
            rate: Number(day.rate) || 0,
            amount: Number(day.amount) || ((Number(day.rate) || 0) * (Number(day.vehicleCount || day.quantity) || 1)),
            vehicleCount: Number(day.vehicleCount || day.quantity) || 1,
            duty: day.duty || day.route || day.description || '',
            description: day.duty || day.route || day.description || 'Standard Duty'
        }));
    }

    if (req.body.totalAmount !== undefined) {
        req.body.totalAmount = Number(req.body.totalAmount) || 0;
    }

    // Preserve advanceDate on confirmed leads so rate revisions never wipe out conversion dates
    if (!req.body.advanceDate && lead.advanceDate) {
        delete req.body.advanceDate;
    }

    if (req.body.priority === 'Lost' || req.body.status === 'Lost' || req.body.status === 'Cancelled') {
        req.body.priority = 'Lost';
        req.body.status = 'Lost';
    } else if (req.body.priority && req.body.priority !== 'Lost' && (lead.status === 'Lost' || lead.status === 'Cancelled' || lead.priority === 'Lost')) {
        if (!lead.bookingId && !lead.bookingRef) {
            req.body.status = 'New';
        }
    } else if (isAlreadyConfirmed && lead.status === 'Confirmed') {
        req.body.status = 'Confirmed';
    }

    const updatedLead = await Lead.findByIdAndUpdate(
        req.params.id,
        req.body,
        { new: true, runValidators: true, timestamps: !isAlreadyConfirmed }
    );

    // If this lead is already converted to a Booking, sync revised package rates/details to the Booking
    // while strictly preserving all assigned Drivers, Vehicles, and Live DRS duties.
    if (isAlreadyConfirmed && updatedLead) {
        try {
            const DRSDuty = require('../models/DRSDuty');
            const toISTDateStr = (val) => {
                if (!val) return '';
                if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) return val.trim();
                const dt = new Date(val);
                if (isNaN(dt.getTime())) return (typeof val === 'string' && val.includes('T')) ? val.slice(0, 10) : '';
                const ist = new Date(dt.getTime() + (5.5 * 60 * 60 * 1000));
                return ist.toISOString().slice(0, 10);
            };

            const bkgMatch = {
                $or: [
                    ...(updatedLead.bookingRef ? [{ _id: updatedLead.bookingRef }] : []),
                    { lead: updatedLead._id },
                    ...(updatedLead.bookingId ? [{ bookingId: updatedLead.bookingId }] : []),
                    ...(updatedLead.clientCode ? [{ clientCode: updatedLead.clientCode }, { bookingId: updatedLead.clientCode }] : [])
                ]
            };
            const linkedBkg = await Booking.findOne(bkgMatch);
            if (linkedBkg) {
                if (req.body.status === 'Confirmed' || updatedLead.status === 'Confirmed') {
                    if (linkedBkg.bookingStatus === 'Cancelled') {
                        linkedBkg.bookingStatus = 'Confirmed';
                    }
                }
                if (req.body.totalAmount !== undefined && Number(req.body.totalAmount) > 0) {
                    linkedBkg.totalAmount = Number(req.body.totalAmount);
                    linkedBkg.packagePrice = Number(req.body.totalAmount);
                    const fuelDed = linkedBkg.guestFuelFilled ? (Number(linkedBkg.guestFuelAmount) || 0) : 0;
                    linkedBkg.balanceDue = Math.max(0, linkedBkg.totalAmount - (Number(linkedBkg.advancePaid) || 0) - fuelDed);
                    linkedBkg.paymentStatus = linkedBkg.balanceDue <= 0 ? 'Full Received' : (((Number(linkedBkg.advancePaid) || 0) + fuelDed) > 0 ? 'Partial' : 'Pending');
                }
                if (req.body.clientName) linkedBkg.clientName = req.body.clientName;
                if (req.body.mobileNumber) linkedBkg.mobileNumber = req.body.mobileNumber;
                if (req.body.travelStartDate) linkedBkg.travelStartDate = req.body.travelStartDate;
                if (req.body.travelEndDate) linkedBkg.travelEndDate = req.body.travelEndDate;
                if (req.body.excludedDates !== undefined) {
                    linkedBkg.excludedDates = Array.isArray(req.body.excludedDates) ? req.body.excludedDates : [];
                }
                if (req.body.isBreakTour !== undefined) {
                    linkedBkg.isBreakTour = Boolean(req.body.isBreakTour);
                }
                if (req.body.activeDaysCount !== undefined) {
                    linkedBkg.activeDaysCount = Number(req.body.activeDaysCount) || 0;
                }
                if (req.body.carType) linkedBkg.vehicleType = req.body.carType;
                if (req.body.numberOfCars !== undefined) {
                    linkedBkg.numberOfCars = Math.max(Number(linkedBkg.numberOfCars) || 1, Number(req.body.numberOfCars) || 1);
                }
                if (req.body.vehicleMatrix) linkedBkg.vehicleMatrix = req.body.vehicleMatrix;

                // Fetch all existing DRS duties so we NEVER lose driver/vehicle assignments on lead edit/extension
                const drsMatchOr = [];
                if (Array.isArray(linkedBkg.drsDuties) && linkedBkg.drsDuties.length > 0) {
                    drsMatchOr.push({ _id: { $in: linkedBkg.drsDuties } });
                }
                if (linkedBkg._id) drsMatchOr.push({ bookingRef: linkedBkg._id });
                if (linkedBkg.bookingId) drsMatchOr.push({ bookingId: linkedBkg.bookingId });
                const existingDuties = drsMatchOr.length > 0 ? await DRSDuty.find({ $or: drsMatchOr }) : [];

                if (Array.isArray(req.body.itinerary) && req.body.itinerary.length > 0) {
                    const existingItin = Array.isArray(linkedBkg.itinerary) ? linkedBkg.itinerary : [];
                    const newDateSet = new Set(req.body.itinerary.map(item => toISTDateStr(item.date)).filter(Boolean));

                    linkedBkg.itinerary = req.body.itinerary.map((d, idx) => {
                        const dDateStr = toISTDateStr(d.date);
                        const dDayNo = Number(d.dayNo || d.day) || (idx + 1);

                        const prev = existingItin.find(e => dDateStr && toISTDateStr(e.date) === dDateStr)
                            || existingItin.find(e => {
                                const eDateStr = toISTDateStr(e.date);
                                return (!eDateStr || !newDateSet.has(eDateStr)) && Number(e.dayNo || e.day) === dDayNo;
                            })
                            || existingItin[idx]
                            || {};
                        const prevObj = prev.toObject ? prev.toObject() : prev;

                        const matchedDrs = existingDuties.find(dr => dDateStr && toISTDateStr(dr.date) === dDateStr)
                            || existingDuties.find(dr => {
                                const drDateStr = toISTDateStr(dr.date);
                                return (!drDateStr || !newDateSet.has(drDateStr)) && Number(dr.dayNo) === dDayNo;
                            })
                            || null;

                        const resolvedDriverObj = d.driver || prevObj.driver || matchedDrs?.driver || null;
                        const resolvedDriverName = d.driverName || prevObj.driverName || matchedDrs?.customDriverName || '';
                        const resolvedDriverId = d.driverId
                            || prevObj.driverId
                            || (matchedDrs?.driver ? String(matchedDrs.driver) : (resolvedDriverName ? 'custom' : ''));
                        const resolvedDriverPhone = d.driverPhone || prevObj.driverPhone || matchedDrs?.driverMobile || '';

                        const resolvedIsOutside = Boolean(
                            d.isOutsideCar || prevObj.isOutsideCar || matchedDrs?.isOutsideCar
                        );
                        const resolvedVehicleObj = resolvedIsOutside
                            ? null
                            : (d.vehicle || prevObj.vehicle || matchedDrs?.vehicle || null);
                        const resolvedVehicleNumber = d.vehicleNumber || prevObj.vehicleNumber || matchedDrs?.customCarNumber || '';
                        const resolvedVehicleId = d.vehicleId
                            || prevObj.vehicleId
                            || (resolvedVehicleObj ? String(resolvedVehicleObj) : (resolvedIsOutside ? 'custom' : ''));

                        const preservedAmount = Number(d.amount) > 0
                            ? Number(d.amount)
                            : (Number(matchedDrs?.revenue) || Number(prevObj.amount) || 0);
                        const preservedRate = Number(d.rate) > 0
                            ? Number(d.rate)
                            : (Number(prevObj.rate) || Number(matchedDrs?.revenue) || 0);

                        return {
                            ...prevObj,
                            ...d,
                            dayNo: dDayNo,
                            rate: preservedRate,
                            amount: preservedAmount,
                            time: d.time || prevObj.time || matchedDrs?.pickupTime || '09:00 AM',
                            pickupPoint: d.pickupPoint || prevObj.pickupPoint || matchedDrs?.pickupPoint || '',
                            stayType: d.stayType || prevObj.stayType || matchedDrs?.stayType || '',
                            driver: resolvedDriverObj,
                            driverId: resolvedDriverId,
                            driverName: resolvedDriverName,
                            driverPhone: resolvedDriverPhone,
                            vehicle: resolvedVehicleObj,
                            vehicleId: resolvedVehicleId,
                            vehicleNumber: resolvedVehicleNumber,
                            outsideVehicleRef: d.outsideVehicleRef || prevObj.outsideVehicleRef || null,
                            isOutsideCar: resolvedIsOutside,
                            ownerName: d.ownerName || prevObj.ownerName || matchedDrs?.vendorName || '',
                            vendorName: d.vendorName || prevObj.vendorName || matchedDrs?.vendorName || '',
                            buyAmount: Number(d.buyAmount) > 0
                                ? Number(d.buyAmount)
                                : (Number(prevObj.buyAmount) > 0 ? Number(prevObj.buyAmount) : (Number(matchedDrs?.vendorPayout) || 0))
                        };
                    });
                    linkedBkg.markModified('itinerary');
                }

                // Retain all linked DRSDuty IDs on booking & keep guest contact details in sync
                if (existingDuties.length > 0) {
                    const existingDutyIds = existingDuties.map(d => d._id);
                    if (!Array.isArray(linkedBkg.drsDuties) || linkedBkg.drsDuties.length < existingDutyIds.length) {
                        linkedBkg.drsDuties = existingDutyIds;
                    }
                    const drsContactUpdate = {};
                    if (req.body.clientName) drsContactUpdate.clientName = req.body.clientName;
                    if (req.body.mobileNumber) drsContactUpdate.mobileNumber = req.body.mobileNumber;
                    if (Object.keys(drsContactUpdate).length > 0) {
                        await DRSDuty.updateMany(
                            { _id: { $in: existingDutyIds } },
                            { $set: drsContactUpdate }
                        );
                    }
                }

                await linkedBkg.save({ validateBeforeSave: false });

                // Auto-heal lead.bookingRef / lead.bookingId if previously cleared
                if (!updatedLead.bookingRef || !updatedLead.bookingId) {
                    await Lead.findByIdAndUpdate(
                        updatedLead._id,
                        {
                            $set: {
                                bookingRef: linkedBkg._id,
                                bookingId: updatedLead.bookingId || linkedBkg.bookingId
                            }
                        },
                        { timestamps: false }
                    );
                }
            }
        } catch (syncBkgErr) {
            console.error('Error syncing lead rate revision to booking:', syncBkgErr);
        }
    }

    res.json(updatedLead);
});

// @desc    Delete a lead
// @route   DELETE /api/leads/single/:id
// @access  Private/AdminOrExecutive
const deleteLead = asyncHandler(async (req, res) => {
    const lead = await Lead.findById(req.params.id);

    if (!lead) {
        res.status(404);
        throw new Error('Lead not found');
    }

    // Cascade clean associated booking, DRS duties, and ledgers
    try {
        const BankTransaction = require('../models/BankTransaction');
        const CashTransaction = require('../models/CashTransaction');
        const DRSDuty = require('../models/DRSDuty');
        const LedgerEntry = require('../models/LedgerEntry');

        const bookingIds = [];
        if (lead.bookingRef) bookingIds.push(lead.bookingRef);
        const linkedBookings = await Booking.find({
            $or: [
                { lead: lead._id },
                { bookingCode: lead.leadId },
                { clientCode: lead.leadId }
            ]
        });
        linkedBookings.forEach(b => bookingIds.push(b._id));

        await Booking.deleteMany({ _id: { $in: bookingIds } });
        await DRSDuty.deleteMany({
            $or: [
                { leadId: lead._id },
                { bookingRef: { $in: bookingIds } }
            ]
        });
        await LedgerEntry.deleteMany({
            $or: [
                { referenceId: lead._id },
                { referenceId: { $in: bookingIds } }
            ]
        });

        // Update financial transactions to "Delete by system"
        await BankTransaction.updateMany(
            {
                $or: [
                    { leadRef: lead._id },
                    { bookingRef: { $in: bookingIds } }
                ]
            },
            {
                $set: {
                    description: 'Delete by system',
                    guestName: 'Delete by system',
                    clientRef: null,
                    bookingRef: null,
                    leadRef: null
                }
            }
        );

        await CashTransaction.updateMany(
            {
                $or: [
                    { leadRef: lead._id },
                    { bookingRef: { $in: bookingIds } }
                ]
            },
            {
                $set: {
                    description: 'Delete by system',
                    guestName: 'Delete by system',
                    clientRef: null,
                    bookingRef: null,
                    leadRef: null
                }
            }
        );
    } catch (cleanupErr) {
        console.error('Error cleaning up associated lead records:', cleanupErr);
    }

    await lead.deleteOne();
    res.json({ message: 'Lead removed successfully' });
});

// @desc    Convert lead to booking (Creates Booking, DRS entries, and ledger records)
// @route   POST /api/leads/:id/convert
// @access  Private/AdminOrExecutive
const convertToBooking = asyncHandler(async (req, res) => {
    const {
        advancePayment, advancePaymentDate, paymentMode, paymentReference, termsAndConditions,
        notes, adminOverrideReason, bankAccountId, paymentScreenshot
    } = req.body;

    // Atomic check-and-lock so concurrent / double-click confirms cannot create duplicate bookings/advances
    const lead = await Lead.findOneAndUpdate(
        { _id: req.params.id, status: { $nin: ['Confirmed', 'Converting', 'Converted'] } },
        { $set: { status: 'Converting' } },
        { new: false }
    );
    if (!lead) {
        const existing = await Lead.findById(req.params.id).select('status').lean();
        if (!existing) {
            res.status(404);
            throw new Error('Lead not found');
        }
        res.status(409);
        throw new Error(existing.status === 'Converting' ? 'Booking confirmation is already in progress, please wait.' : 'Lead is already confirmed');
    }

    const originalStatus = lead.status || 'New';

    try {
    const advance = Number(advancePayment) || 0;
    if (advance <= 0 && !adminOverrideReason) {
        res.status(400);
        throw new Error('Advance payment or admin override reason is required to confirm booking');
    }

    // 1. Generate unique sequential Booking ID (e.g. LK-BKG-2026-00001)
    let bookingId = lead.clientCode;
    if (!bookingId) {
        bookingId = await getNextSequence('LK-BKG');
    }

    // 2. Determine GST breakdown based on GST mode and lead/company settings
    const companyData = await Company.findById(lead.company);
    const gstRate = Number(lead.gstRate) || companyData?.gstRate || 5;
    let taxableAmount = 0;
    let gstAmount = 0;
    const totalFare = Number(lead.totalAmount) || 0;

    if (lead.gstMode === 'GST Extra') {
        taxableAmount = totalFare;
        gstAmount = Number(((totalFare * gstRate) / 100).toFixed(2));
    } else if (lead.gstMode === 'GST Inclusive') {
        taxableAmount = Number((totalFare / (1 + (gstRate / 100))).toFixed(2));
        gstAmount = Number((totalFare - taxableAmount).toFixed(2));
    } else {
        // No GST or RCM
        taxableAmount = totalFare;
        gstAmount = 0;
    }

    const grandTotal = lead.gstMode === 'GST Extra' ? (totalFare + gstAmount) : totalFare;
    const balanceDue = grandTotal - advance;

    // 3. Client & Ledger Records (Support Travel Agent vs Direct Client)
    let client = null;
    if (lead.bookingReference === 'Travel Agent' && lead.travelAgent) {
        client = await Client.findById(lead.travelAgent);
    }
    if (!client && lead.mobileNumber && lead.mobileNumber !== 'TBA') {
        client = await Client.findOne({ company: lead.company, mobile: lead.mobileNumber });
    }

    if (!client) {
        const isAgent = lead.bookingReference === 'Travel Agent';
        client = await Client.create({
            company: lead.company,
            name: isAgent ? (lead.travelAgentName || lead.clientName) : lead.clientName,
            mobile: (lead.mobileNumber && lead.mobileNumber !== 'TBA') ? lead.mobileNumber : `AGENT-${Date.now().toString().slice(-6)}`,
            clientType: isAgent ? 'Travel Agent' : 'Direct',
            agencyName: isAgent ? (lead.travelAgentName || '') : '',
            totalBilled: grandTotal,
            totalPaid: advance,
            balance: balanceDue
        });
    } else {
        client.totalBilled += grandTotal;
        client.totalPaid += advance;
        client.balance += balanceDue;
        await client.save();
    }

    // Create Bill Entry in Client / Agent Ledger
    const billDesc = lead.bookingReference === 'Travel Agent'
        ? `Booking Confirmed (${bookingId}) - Agent: ${lead.travelAgentName || client.name} (Guest: ${lead.clientName})`
        : `Booking Confirmed (${bookingId}) - ${lead.clientName}`;

    await LedgerEntry.create({
        client: client._id,
        company: lead.company,
        type: 'Bill',
        amount: grandTotal,
        taxableAmount,
        gstAmount,
        description: billDesc,
        referenceId: lead._id
    });

    // Record into Cash Book or Bank Book & Create Advance Payment Entry if paid
    let bank = null;
    if (advance > 0) {
        const isCash = (
            paymentMode === 'Cash' ||
            paymentMode === 'Driver Cash' ||
            paymentMode === 'Cash to Company' ||
            (paymentMode && paymentMode.toLowerCase().includes('cash'))
        );

        if (!isCash && bankAccountId) {
            bank = await BankAccount.findById(bankAccountId);
        }

        const effectiveModeLabel = isCash ? 'Cash' : (bank?.bankName || paymentMode || 'Cash');

        const advLedger = await LedgerEntry.create({
            client: client._id,
            company: lead.company,
            type: 'Advance',
            amount: advance,
            date: advancePaymentDate ? new Date(advancePaymentDate) : new Date(),
            description: `Advance received for Booking ${bookingId} via ${effectiveModeLabel} ${paymentReference ? `(Ref: ${paymentReference})` : ''}`,
            referenceId: lead._id,
            bankName: isCash ? 'Cash' : (bank?.bankName || ''),
            paymentMode: effectiveModeLabel
        });

        if (isCash) {
            try {
                await CashTransaction.create({
                    company: lead.company,
                    type: 'IN',
                    amount: advance,
                    category: 'Booking Advance',
                    reference: paymentReference || '',
                    receiptPhoto: paymentScreenshot || '',
                    description: `Advance Payment Received - ${lead.clientName}`,
                    leadRef: lead._id,
                    clientRef: client._id,
                    guestName: lead.clientName || '',
                    sourceId: advLedger._id,
                    sourceType: 'LedgerEntry',
                    date: advancePaymentDate ? new Date(advancePaymentDate) : new Date(),
                    createdBy: req.user ? req.user._id : null
                });
                await Company.findByIdAndUpdate(lead.company, {
                    $inc: { cashBalance: advance }
                });
            } catch (cashErr) {
                console.error('Error creating cash transaction for advance:', cashErr);
            }
        } else if (bank) {
            await BankTransaction.create({
                company: lead.company,
                bankAccount: bank._id,
                bankName: bank.bankName,
                type: 'IN',
                amount: advance,
                category: 'Booking Advance',
                paymentMode: paymentMode || 'UPI / QR Code',
                reference: paymentReference || '',
                paymentScreenshot: paymentScreenshot || '',
                description: `Advance Payment Received - ${lead.clientName}`,
                leadRef: lead._id,
                clientRef: client._id,
                sourceId: advLedger._id,
                sourceType: 'LedgerEntry',
                date: advancePaymentDate ? new Date(advancePaymentDate) : new Date(),
                createdBy: req.user ? req.user._id : null
            });
            await BankAccount.findByIdAndUpdate(bank._id, { $inc: { currentBalance: advance } });
        }
    }

    // 4. Do NOT auto-create Live DRS (DRSDuty) entries here.
    // Live DRS entries are ONLY created when the user completes "Assign Drivers & Vehicles" in Confirmed Bookings.
    const drsEntries = [];

    const isAgent = lead.bookingReference === 'Travel Agent' || lead.source === 'Agent';
    const agentName = lead.travelAgentName || (client && client.clientType === 'Travel Agent' ? (client.agencyName || client.name) : '');
    const agentMob = lead.travelAgentMobile || (client && client.clientType === 'Travel Agent' ? client.mobile : '');

    // 5. Create or revive existing Booking document
    let booking = await Booking.findOne({
        $or: [
            { bookingId, company: lead.company },
            { lead: lead._id, company: lead.company }
        ]
    });

    const bkgData = {
        bookingId,
        clientCode: lead.clientCode || lead.leadId,
        company: lead.company,
        lead: lead._id,
        client: client._id,
        salesPerson: lead.salesPerson,
        source: lead.source || lead.reference || 'Direct',
        bookingReference: isAgent ? 'Travel Agent' : (lead.bookingReference || 'Direct'),
        travelAgent: lead.travelAgent || null,
        travelAgentName: agentName,
        travelAgentMobile: agentMob,
        bankAccount: bank ? bank._id : null,
        bankName: bank ? bank.bankName : '',
        paymentMode: paymentMode || 'UPI / QR Code',
        paymentReference: paymentReference || '',
        paymentScreenshot: paymentScreenshot || '',
        clientName: lead.clientName,
        mobileNumber: lead.mobileNumber,
        alternateMobile: lead.alternateMobile,
        email: lead.email,
        gstin: lead.gstin,
        bookingDate: new Date(),
        travelStartDate: lead.travelStartDate,
        travelEndDate: lead.travelEndDate,
        isBreakTour: lead.isBreakTour || (Array.isArray(lead.excludedDates) && lead.excludedDates.length > 0),
        excludedDates: lead.excludedDates || [],
        activeDaysCount: lead.activeDaysCount || 0,
        vehicleType: lead.carType,
        numberOfCars: lead.numberOfCars,
        itinerary: lead.itinerary || [],
        totalAmount: grandTotal,
        advancePaid: advance,
        advanceDate: advancePaymentDate || new Date(),
        balanceDue: balanceDue,
        gstMode: lead.gstMode,
        gstRate,
        taxableAmount,
        gstAmount,
        bookingStatus: (() => {
            const effEnd = lead.travelEndDate || lead.travelStartDate;
            if (effEnd) {
                const endD = new Date(effEnd);
                endD.setHours(0, 0, 0, 0);
                const todayD = new Date();
                todayD.setHours(0, 0, 0, 0);
                if (endD < todayD) return 'Completed';
            }
            return 'Confirmed';
        })(),
        paymentStatus: advance >= grandTotal ? 'Full Received' : (advance > 0 ? 'Advance Received' : 'No Advance'),
        vehicleMatrix: (() => {
            const hasData = (m) => m && (Number(m.totalKmRun) > 0 || Number(m.fuelCost) > 0 || Number(m.driverSalary) > 0);
            if (hasData(lead.vehicleMatrix)) return lead.vehicleMatrix;
            if (Array.isArray(lead.vehicleMatrices)) {
                const found = lead.vehicleMatrices.find(m => hasData(m));
                if (found) return found;
            }
            return lead.vehicleMatrix || {};
        })(),
        termsAndConditions: termsAndConditions || [
            'All rates are strictly subject to vehicle availability at the time of confirmation.',
            'Toll, Tax, Parking, State Border Tax will be charged on actuals unless explicitly mentioned.',
            'Air conditioner will not work in stationary/parked vehicle or uphill driving.',
            'Night driving charge applies between 10:00 PM and 06:00 AM.'
        ],
        notes: notes || adminOverrideReason || ''
    };

    if (booking) {
        Object.assign(booking, bkgData);
        booking.drsDuties = booking.drsDuties || [];
        await booking.save();
    } else {
        booking = await Booking.create({
            ...bkgData,
            drsDuties: []
        });
    }

    // Link bookingRef to BankTransaction / CashTransaction if created
    if (advance > 0) {
        if (bank) {
            await BankTransaction.updateMany({ leadRef: lead._id, bookingRef: null }, { bookingRef: booking._id });
        }
        await CashTransaction.updateMany(
            { leadRef: lead._id, bookingRef: null },
            { bookingRef: booking._id, bookingId: booking.bookingCode || booking.bookingId || '' }
        );
    }

    // 6. Update lead status and reference
    lead.status = 'Confirmed';
    lead.advancePayment = advance;
    lead.advanceDate = advancePaymentDate || new Date();
    lead.bookingId = bookingId;
    lead.bookingRef = booking._id;
    await lead.save();

    res.json({
        message: 'Booking confirmed successfully',
        clientCode: lead.clientCode || lead.leadId,
        bookingId: bookingId,
        booking,
        lead,
        createdDutiesCount: 0
    });
    } catch (convErr) {
        try {
            await Lead.findByIdAndUpdate(lead._id, { $set: { status: originalStatus } }, { timestamps: false });
        } catch (_) {}
        throw convErr;
    }
});

// @desc    Add a remark to a lead
// @route   POST /api/leads/:id/remarks
// @access  Private/Admin
const addLeadRemark = asyncHandler(async (req, res) => {
    const { text, attachmentUrl } = req.body;
    
    if (!text) {
        return res.status(400).json({ message: 'Remark text is required' });
    }

    const lead = await Lead.findById(req.params.id);
    
    if (!lead) {
        return res.status(404).json({ message: 'Lead not found' });
    }

    lead.remarksHistory.push({
        text,
        attachmentUrl: attachmentUrl || null,
        date: new Date()
    });

    await lead.save();
    res.status(201).json(lead);
});

module.exports = {
    getLeads,
    checkDuplicatePhone,
    getLeadById,
    createLead,
    updateLead,
    deleteLead,
    convertToBooking,
    getNextClientCodePreview,
    addLeadRemark
};
