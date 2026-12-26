const mongoose = require('mongoose');

const outsideAuditLogSchema = new mongoose.Schema({
    company: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true
    },
    action: {
        type: String,
        required: true,
        trim: true
    },
    entityType: {
        type: String,
        trim: true,
        default: ''
    },
    entityId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    before: {
        type: mongoose.Schema.Types.Mixed,
        default: null
    },
    after: {
        type: mongoose.Schema.Types.Mixed,
        default: null
    },
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }
}, { timestamps: true });

outsideAuditLogSchema.index({ company: 1, createdAt: -1 });

module.exports = mongoose.model('OutsideAuditLog', outsideAuditLogSchema);
