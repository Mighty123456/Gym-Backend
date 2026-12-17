const express = require('express');
const jwt = require('jsonwebtoken');
const router = express.Router();
const attendanceController = require('../controllers/attendanceController');
const { protect } = require('../middleware/auth');
const { upload, handleUploadError } = require('../middleware/upload');
const { checkInLimiter } = require('../middleware/rateLimiter');

// Public Member Check-In endpoints (from gym entrance QR scan or kiosk)
router.post('/public-check-in', checkInLimiter, attendanceController.publicCheckIn);
router.post('/upload-photo', checkInLimiter, upload.single('photo'), handleUploadError, attendanceController.uploadCheckInPhoto);

// EventSource can't send an Authorization header. Instead of putting the long-lived admin
// JWT in the URL (where it lands in access logs / proxies / history), the client first asks
// for a 60-second ticket that is only valid for opening the live stream.
const SSE_TICKET_TTL = '60s';

const issueStreamTicket = (req, res) => {
  const ticket = jwt.sign(
    { id: req.user.id, role: req.user.role, tokenVersion: req.user.tokenVersion, purpose: 'sse' },
    process.env.JWT_SECRET,
    { expiresIn: SSE_TICKET_TTL }
  );
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'success', ticket });
};

const ticketFromQuery = (req, res, next) => {
  if (req.headers.authorization) return next();
  const ticket = req.query.ticket;
  if (typeof ticket !== 'string' || !ticket) {
    return res.status(401).json({ status: 'error', message: 'Stream ticket required' });
  }
  try {
    const decoded = jwt.verify(ticket, process.env.JWT_SECRET);
    if (decoded.purpose !== 'sse') throw new Error('wrong purpose');
  } catch (e) {
    return res.status(401).json({ status: 'error', message: 'Invalid or expired stream ticket' });
  }
  req.sseTicket = true; // lets protect() accept an 'sse' purpose token on this route only
  req.headers.authorization = `Bearer ${ticket}`;
  next();
};

// Protected routes for Receptionist / Admin
router.post('/check-in', protect, attendanceController.checkInMember);
router.delete('/:id', protect, attendanceController.deletePunch);
router.get('/today', protect, attendanceController.getDateAttendance);
router.get('/absent', protect, attendanceController.getAbsentMembers);
router.get('/milestones', protect, attendanceController.getTodayMilestones);
router.get('/member/:userId', protect, attendanceController.getMemberAttendanceStats);
// Live feed carries member names, photos, plans and expiry — staff only
router.post('/stream-ticket', protect, issueStreamTicket);
router.get('/live-stream', ticketFromQuery, protect, attendanceController.streamLiveAttendance);
router.get('/pending-photos', protect, attendanceController.listPendingPhotos);
router.post('/approve-photo/:userId', protect, attendanceController.approveCheckInPhoto);
router.post('/reject-photo/:userId', protect, attendanceController.rejectCheckInPhoto);

module.exports = router;
