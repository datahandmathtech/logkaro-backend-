const mongoose = require('mongoose');

const vendorBillSchema = new mongoose.Schema({
    company: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true
    },
    vendorRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'OutsideVendor',
        required: true
    },
    vendorName: {
        type: String,
        trim: true,
        required: true
    },
    payeeName: {
        type: String,
        trim: true,
        default: ''
    },
    number: {
        type: String,
        trim: true,
        required: true
    },
    normalizedNumber: {
        type: String,
        trim: true,
        required: true
    },
    date: {
        type: String, // YYYY-MM-DD (IST operational date)
        required: true
    },
    serviceMonth: {
        type: String, // YYYY-MM
        default: ''
    },
    serviceRange: {
        type: String,
        default: ''
    },
    dutyIds: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Vehicle'
    }],
    categories: [{
        type: String,
        trim: true
    }],
    baseAmount: {
        type: Number,
        required: true,
        min: 0
    },
    adjustmentAmount: {
        type: Number,
        default: 0
    },
    adjustmentReason: {
        type: String,
        trim: true,
        default: ''
    },
    grossAmount: {
        type: Number,
        required: true
    },
    faceAmount: {
        type: Number,
        required: true
    },
    offsetAtBill: {
        type: Number,
        default: 0
    },
    held: {
        type: Boolean,
        default: false
    },
    note: {
        type: String,
        trim: true,
        default: ''
    },
    attachment: {
        url: { type: String, default: '' },
        name: { type: String, default: '' },
        mimeType: { type: String, default: '' },
        size: { type: Number, default: 0 }
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }
}, { timestamps: true });

vendorBillSchema.index({ company: 1, vendorRef: 1, normalizedNumber: 1 }, { unique: true });
vendorBillSchema.index({ company: 1, date: -1 });
vendorBillSchema.index({ company: 1, vendorRef: 1, date: -1 });

module.exports = mongoose.model('VendorBill', vendorBillSchema);
