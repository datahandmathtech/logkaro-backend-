const mongoose = require('mongoose');

const vendorBillAllocationSchema = new mongoose.Schema({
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
    voucherKind: {
        type: String,
        enum: ['payment', 'advance', 'sell', 'opening_dr'],
        required: true
    },
    voucherId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    targetKind: {
        type: String,
        enum: ['bill', 'opening_cr'],
        default: 'bill'
    },
    targetId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    amount: {
        type: Number,
        required: true,
        min: 0.01
    },
    date: {
        type: String, // YYYY-MM-DD
        required: true
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }
}, { timestamps: true });

vendorBillAllocationSchema.index({ company: 1, vendorRef: 1 });
vendorBillAllocationSchema.index({ voucherId: 1 });
vendorBillAllocationSchema.index({ targetId: 1 });

module.exports = mongoose.model('VendorBillAllocation', vendorBillAllocationSchema);
