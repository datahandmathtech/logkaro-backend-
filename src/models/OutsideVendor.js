const mongoose = require('mongoose');

const rateRowSchema = new mongoose.Schema({
    name: { type: String, trim: true, default: '' },
    mode: { type: String, enum: ['fixed', 'hourly'], default: 'fixed' },
    hours: { type: String, trim: true, default: '' },
    km: { type: String, trim: true, default: '' },
    prices: [{ type: String, trim: true, default: '' }]
}, { _id: false });

const rememberedCarSchema = new mongoose.Schema({
    plate: { type: String, trim: true, uppercase: true, required: true },
    model: { type: String, trim: true, default: '' },
    driver: { type: String, trim: true, default: '' },
    mobile: { type: String, trim: true, default: '' }
}, { _id: true });

const outsideVendorSchema = new mongoose.Schema({
    company: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true
    },
    code: {
        type: String,
        trim: true,
        default: 'V-001'
    },
    name: {
        type: String,
        required: true,
        trim: true
    },
    normalizedName: {
        type: String,
        required: true,
        trim: true
    },
    type: {
        type: String,
        enum: ['regular', 'casual'],
        default: 'regular'
    },
    mobile: { type: String, trim: true, default: '' },
    contact: { type: String, trim: true, default: '' },
    city: { type: String, trim: true, default: '' },
    address: { type: String, trim: true, default: '' },
    gstin: { type: String, trim: true, uppercase: true, default: '' },
    openingBalance: {
        amount: { type: Number, default: 0, min: 0 },
        side: { type: String, enum: ['cr', 'dr'], default: 'cr' },
        date: { type: String, trim: true, default: '' }
    },
    rateCard: {
        cars: { type: [String], default: [] },
        rows: { type: [rateRowSchema], default: [] }
    },
    rememberedCars: {
        type: [rememberedCarSchema],
        default: []
    },
    categories: {
        type: [String],
        default: ['Regular supply']
    },
    isActive: {
        type: Boolean,
        default: true
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }
}, { timestamps: true });

outsideVendorSchema.index({ company: 1, normalizedName: 1 }, { unique: true });
outsideVendorSchema.index({ company: 1, isActive: 1 });

module.exports = mongoose.model('OutsideVendor', outsideVendorSchema);
