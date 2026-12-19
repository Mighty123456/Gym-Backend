const mongoose = require('mongoose');

const attendanceSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  userName: {
    type: String,
    required: true
  },
  userPhone: {
    type: String
  },
  plan: {
    type: String
  },
  date: {
    type: String, // Format: YYYY-MM-DD
    required: true,
    index: true
  },
  checkInTime: {
    type: Date,
    default: Date.now
  },
  status: {
    type: String,
    enum: ['active', 'expiring', 'expired'],
    default: 'active'
  },
  paymentStatus: {
    type: String,
    enum: ['pending', 'confirmed'],
    default: 'confirmed'
  },
  method: {
    type: String,
    enum: ['qr_scan', 'face_scan', 'hybrid', 'manual_punch', 'pin', 'photo_onboarding', 'fingerprint'],
    default: 'qr_scan'
  }
}, {
  timestamps: true
});

// Ensure a member has only 1 attendance punch per day
attendanceSchema.index({ userId: 1, date: 1 }, { unique: true });
attendanceSchema.index({ date: -1, status: 1 });
attendanceSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Attendance', attendanceSchema);
