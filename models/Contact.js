const mongoose = require('mongoose');
const validator = require('validator');

const ContactSchema = new mongoose.Schema({
    name: {
        type: String,
        required: [true, 'Please provide your name'],
        trim: true
    },
    email: {
        type: String,
        // Website inquiries always have an email; walk-in / phone leads added by staff may not
        required: [function () { return !this.source || this.source === 'website'; }, 'Please provide your email'],
        trim: true,
        lowercase: true,
        default: '',
        // Same check as the controller (validator.isEmail). The old regex rejected valid
        // addresses the controller accepted (name+tag@…, .info/.online TLDs) → 500 on save.
        validate: [(v) => !v || validator.isEmail(String(v)), 'Please add a valid email']
    },
    phone: {
        // Optional: the contact form and controller treat phone as optional
        type: String,
        default: '',
        maxlength: 20
    },
    subject: {
        type: String,
        required: [true, 'Please add a subject'],
        trim: true
    },
    message: {
        type: String,
        required: [true, 'Please add a message'],
        // Matches the controller's 2000-char cut (was 1000 → long messages failed validation)
        maxlength: [2000, 'Message cannot be more than 2000 characters']
    },
    // Lead pipeline: unread → read → replied → joined | closed
    status: {
        type: String,
        enum: ['unread', 'read', 'replied', 'joined', 'closed'],
        default: 'unread'
    },
    // Where the lead came from: website contact form, or added by staff at the desk
    source: {
        type: String,
        enum: ['website', 'walk-in', 'phone', 'instagram', 'referral', 'other'],
        default: 'website'
    },
    // Private staff note and next follow-up (never shown to the visitor)
    adminNote: { type: String, trim: true, maxlength: 1000, default: '' },
    followUpAt: { type: Date, default: null },
    createdAt: {
        type: Date,
        default: Date.now
    }
}, { timestamps: true });

// Admin inbox lists newest first; status filters unread/replied
ContactSchema.index({ createdAt: -1 });
ContactSchema.index({ status: 1, createdAt: -1 });
ContactSchema.index({ followUpAt: 1 });

module.exports = mongoose.model('Contact', ContactSchema);
