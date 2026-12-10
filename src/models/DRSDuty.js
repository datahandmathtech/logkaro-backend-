const mongoose = require('mongoose');

const drsDutySchema = new mongoose.Schema({
    company: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true
    },
    leadId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Lead',
        default: null
    },
    bookingId: {
        type: String,
        default: null
    },
    bookingRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Booking',
        default: null
    },
    clientName: {
        type: String,
        required: true
    },
    mobileNumber: {
        type: String,
        default: ''
    },
    hotel: {
        type: String,
        default: ''
    },
    date: {
        type: Date,
        required: true
    },
    time: {
        type: String,
        default: '09:00 AM'
    },
    pickupPoint: {
        type: String,
        default: ''
    },
    duty: {
        type: String,
        default: ''
    },
    dayNo: {
        type: Number,
        default: 1
    },
    carType: {
        type: String,
        default: 'Sedan'
    },
    customCarNumber: {
        type: String,
        default: ''
    },
    km: {
        type: String,
        default: ''
    },
    driver: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    customDriverName: {
        type: String,
        default: ''
    },
    driverMobile: {
        type: String,
        default: ''
    },
    vehicle: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vehicle',
        default: null
    },
    isOutsideCar: {
        type: Boolean,
        default: false
    },
    outsideVehicleRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vehicle',
        default: null
    },
    eventVehicleRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vehicle',
        default: null
    },
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Event',
        default: null
    },
    carIndex: {
        type: Number,
        default: 1
    },
    vendorName: {
        type: String,
        default: ''
    },
    ownerName: {
        type: String,
        default: ''
    },
    vendorPayout: {
        type: Number,
        default: 0
    },
    itinerary: {
        type: String,
        default: ''
    },
    revenue: {
        type: Number,
        default: 0
    },
    advancePaid: {
        type: Number,
        default: 0
    },
    paymentHistory: [{
        amount: { type: Number, required: true },
        date: { type: Date, default: Date.now },
        paymentMode: { type: String, default: 'Cash' },
        bankName: { type: String, default: '' },
        bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount', default: null },
        reference: { type: String, default: '' },
        notes: { type: String, default: '' }
    }],
    guestFuelFilled: {
        type: Boolean,
        default: false
    },
    guestFuelAmount: {
        type: Number,
        default: 0
    },
    cOut: {
        type: String,
        default: ''
    },
    paymentStatus: {
        type: String,
        enum: ['Pending', 'Advance Received', 'Partial', 'Full Received', 'Refund Due'],
        default: 'Pending'
    },
    status: {
        type: String,
        enum: ['Pending', 'Scheduled', 'Assigned', 'Started', 'Ongoing', 'Completed', 'Cancelled', 'No-show'],
        default: 'Pending'
    },
    isDirectBooking: {
        type: Boolean,
        default: true
    },
    guestRemarks: {
        type: String,
        default: ''
    },
    driverNotes: {
        type: String,
        default: ''
    },
    stayType: {
        type: String,
        enum: ['Local', 'Same Day Return', 'Night Hold'],
        default: 'Local'
    },
    dutySlip: {
        slipNumber: { type: String, default: '' },
        status: {
            type: String,
            enum: ['Pending', 'Opened', 'Closed'],
            default: 'Pending'
        },
        openingKm: { type: Number, default: null },
        openingKmPhoto: { type: String, default: '' },
        openedAt: { type: Date, default: null },
        openLocation: {
            latitude: { type: Number, default: 0 },
            longitude: { type: Number, default: 0 },
            address: { type: String, default: '' }
        },
        closingKm: { type: Number, default: null },
        closingKmPhoto: { type: String, default: '' },
        closedAt: { type: Date, default: null },
        closeLocation: {
            latitude: { type: Number, default: 0 },
            longitude: { type: Number, default: 0 },
            address: { type: String, default: '' }
        },
        totalKm: { type: Number, default: 0 },
        extraPickupKm: { type: Number, default: 0 },
        extraReturnKm: { type: Number, default: 0 },
        extraKm: { type: Number, default: 0 },
        totalWithExtraKm: { type: Number, default: 0 },
        extraKmNote: { type: String, default: '' },
        extraKmUpdatedAt: { type: Date, default: null },
        durationMinutes: { type: Number, default: 0 },
        guestSignatureUrl: { type: String, default: '' },
        signedByName: { type: String, default: '' },
        guestRating: { type: Number, default: 0 },
        tollAmount: { type: Number, default: 0 },
        parkingAmount: { type: Number, default: 0 },
        otherCharges: { type: Number, default: 0 },
        cashCollected: { type: Number, default: 0 },
        driverRemarks: { type: String, default: '' }
    }
}, {
    timestamps: true
});

// Index for efficient querying by date and company
drsDutySchema.index({ company: 1, date: 1 });
drsDutySchema.index({ company: 1, bookingId: 1 });

module.exports = mongoose.model('DRSDuty', drsDutySchema);
