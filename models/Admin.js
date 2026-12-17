const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const adminSchema = new mongoose.Schema({
  // Staff accounts: 'owner' has full access; 'receptionist' runs the front desk only.
  // Accounts created before roles existed have no value stored and count as owner (default).
  name: { type: String, trim: true, maxlength: 80, default: '' },
  role: { type: String, enum: ['owner', 'receptionist', 'trainer'], default: 'owner' },
  isActive: { type: Boolean, default: true },
  lastLoginAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  permissions: {
    useCustom: { type: Boolean, default: false },
    sections: { type: [String], default: [] },
    actions: { type: mongoose.Schema.Types.Mixed, default: {} }
  },
  email: {
    type: String,
    required: [true, 'Please provide your email'],
    unique: true,
    lowercase: true,
    index: true
  },
  password: {
    type: String,
    required: [true, 'Please provide a password'],
    minlength: 8,
    select: false
  },
  passwordResetToken: String,
  passwordResetExpires: Date,
  passwordResetOTP: String,
  passwordResetOTPExpires: Date,
  otpFailedAttempts: {
    type: Number,
    default: 0
  },
  otpLockUntil: Date,
  tokenVersion: {
    type: Number,
    default: 0
  }
}, { timestamps: true });

adminSchema.methods.correctPassword = async function (candidatePassword, userPassword) {
  try {
    return await bcrypt.compare(candidatePassword, userPassword);
  } catch (error) {
    console.error('Password comparison error:', error);
    return false;
  }
};

module.exports = mongoose.model('Admin', adminSchema); 