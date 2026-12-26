const mongoose = require('mongoose');

const outsideEventCategorySchema = new mongoose.Schema({
    company: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true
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
    closed: {
        type: Boolean,
        default: false
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }
}, { timestamps: true });

outsideEventCategorySchema.index({ company: 1, normalizedName: 1 }, { unique: true });

module.exports = mongoose.model('OutsideEventCategory', outsideEventCategorySchema);
