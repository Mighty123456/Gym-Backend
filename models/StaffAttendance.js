const mongoose = require('mongoose');

const StaffAttendanceSchema = new mongoose.Schema({
  staff: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true, index: true },
  date: { type: String, required: true }, // YYYY-MM-DD (IST)
  checkInTime: { type: Date, default: Date.now },
  note: { type: String, trim: true, maxlength: 200, default: '' },
}, { timestamps: true });

StaffAttendanceSchema.index({ staff: 1, date: 1 }, { unique: true });

module.exports = mongoose.model('StaffAttendance', StaffAttendanceSchema);
