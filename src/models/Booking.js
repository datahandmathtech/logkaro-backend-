const mongoose = require('mongoose');

const bookingItinerarySchema = new mongoose.Schema({
    dayNo: { type: Number, default: 1 },
    date: { type: Date, required: true },
    time: { type: String, default: '09:00 AM' },
    pickupPoint: { type: String, default: '' },
    duty: { type: String, default: '' },
    description: { type: String, default: '' },
    vehicleType: { type: String, default: '' },
    vehicleCount: { type: Number, default: 1 },
    estimatedKm: { type: Number, default: 0 },
    estimatedHours: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    inclusions: { type: String, default: '' },
    exclusions: { type: String, default: '' },
    specialNotes: { type: String, default: '' },
    // Driver & Vehicle assignment
    driver: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    driverId: { type: String, default: '' },
    driverName: { type: String, default: '' },
    driverPhone: { type: String, default: '' },
    vehicle: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
    vehicleId: { type: String, default: '' },
    vehicleNumber: { type: String, default: '' },
    carIndex: { type: Number, default: 1 },
    outsideVehicleRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
    isOutsideCar: { type: Boolean, default: false },
    ownerName: { type: String, default: '' },
    vendorName: { type: String, default: '' },
    buyAmount: { type: Number, default: 0 }
}, { strict: false });

const bookingSchema = new mongoose.Schema({
    bookingId: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    clientCode: {
        type: String,
        index: true
    },
    company: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true
    },
    lead: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Lead',
        default: null
    },
    client: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Client',
        default: null
    },
    salesPerson: {
        type: String,
        default: ''
    },
    source: {
        type: String,
        default: 'Direct'
    },
    bookingReference: {
        type: String,
        enum: ['Direct', 'Travel Agent'],
        default: 'Direct'
    },
    travelAgent: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Client',
        default: null
    },
    travelAgentName: {
        type: String,
        default: ''
    },
    travelAgentMobile: {
        type: String,
        default: ''
    },
    clientName: {
        type: String,
        default: 'Guest (TBA)'
    },
    mobileNumber: {
        type: String,
        default: 'TBA'
    },
    alternateMobile: {
        type: String,
        default: ''
    },
    email: {
        type: String,
        default: ''
    },
    gstin: {
        type: String,
        default: ''
    },
    bookingDate: {
        type: Date,
        default: Date.now
    },
    travelStartDate: {
        type: Date,
        required: true
    },
    travelEndDate: {
        type: Date,
        required: true
    },
    isBreakTour: {
        type: Boolean,
        default: false
    },
    excludedDates: [{
        type: String
    }],
    activeDaysCount: {
        type: Number,
        default: 0
    },
    vehicleType: {
        type: String,
        required: true
    },
    numberOfCars: {
        type: Number,
        default: 1
    },
    itinerary: [bookingItinerarySchema],
    vehicleMatrix: {
        fuelType: { type: String, default: 'Diesel' },
        totalKmRun: { type: Number, default: 0 },
        vehicleAverage: { type: Number, default: 0 },
        fuelRate: { type: Number, default: 0 },
        fuelCost: { type: Number, default: 0 },
        driverSalary: { type: Number, default: 0 },
        nightHold: { type: Number, default: 0 },
        tollAndParking: { type: Number, default: 0 },
        gstType: { type: String, default: '5% Included' },
        gstAmount: { type: Number, default: 0 },
        packageValue: { type: Number, default: 0 },
        targetPerDay: { type: Number, default: 0 },
        totalCost: { type: Number, default: 0 },
        totalProfit: { type: Number, default: 0 },
        perDayProfit: { type: Number, default: 0 }
    },
    totalAmount: {
        type: Number,
        required: true,
        default: 0
    },
    advancePaid: {
        type: Number,
        default: 0
    },
    advanceDate: {
        type: Date,
        default: null
    },
    guestFuelFilled: {
        type: Boolean,
        default: false
    },
    guestFuelAmount: {
        type: Number,
        default: 0
    },
    balanceDue: {
        type: Number,
        default: 0
    },
    gstMode: {
        type: String,
        enum: ['GST Extra', 'GST Inclusive', 'No GST', 'RCM'],
        default: 'GST Inclusive'
    },
    gstRate: {
        type: Number,
        default: 5
    },
    taxableAmount: {
        type: Number,
        default: 0
    },
    gstAmount: {
        type: Number,
        default: 0
    },
    bookingStatus: {
        type: String,
        enum: ['Confirmed', 'Scheduled', 'Ongoing', 'Completed', 'Invoiced', 'Cancelled', 'Closed'],
        default: 'Confirmed'
    },
    paymentStatus: {
        type: String,
        enum: ['No Advance', 'Pending', 'Advance Received', 'Partial', 'Full Received', 'Refund Due', 'Settled'],
        default: 'Advance Received'
    },
    paymentMode: {
        type: String,
        default: ''
    },
    paymentReference: {
        type: String,
        default: ''
    },
    bankAccount: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'BankAccount',
        default: null
    },
    bankName: {
        type: String,
        default: ''
    },
    paymentScreenshot: {
        type: String,
        default: ''
    },
    termsAndConditions: [{
        type: String
    }],
    notes: {
        type: String,
        default: ''
    },
    drsDuties: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'DRSDuty'
    }]
}, {
    timestamps: true
});

bookingSchema.index({ company: 1, bookingDate: -1 });
bookingSchema.index({ company: 1, bookingStatus: 1 });
bookingSchema.index({ company: 1, createdAt: -1 });
bookingSchema.index({ company: 1, travelStartDate: 1 });

// Safety net: guest-paid fuel always reduces the balance, even if a controller
// recomputed balanceDue as (total - advance) only. Never raises the balance.
bookingSchema.pre('save', function (next) {
    try {
        const fuelDed = (this.guestFuelFilled || Number(this.guestFuelAmount) > 0) ? (Number(this.guestFuelAmount) || 0) : 0;
        if (fuelDed > 0) {
            const total = Number(this.totalAmount || this.packagePrice) || 0;
            const fuelAdjusted = Math.max(0, total - (Number(this.advancePaid) || 0) - fuelDed);
            const current = this.balanceDue === undefined || this.balanceDue === null ? Infinity : Number(this.balanceDue);
            if (fuelAdjusted < current) {
                this.balanceDue = fuelAdjusted;
            }
            if (total > 0 && this.balanceDue <= 0 && this.paymentStatus !== 'Refund Due' && this.paymentStatus !== 'Settled') {
                this.paymentStatus = 'Full Received';
            }
        }
    } catch (e) {
        // never block a save because of this
    }
    next();
});

module.exports = mongoose.model('Booking', bookingSchema);
