const { runInBackground } = require('../utils/background');
const Contact = require('../models/Contact');
const { sendEmail, createContactAdminEmail, createContactUserEmail } = require('../services/emailService');

const validator = require('validator');

// @desc    Submit contact form
// @route   POST /api/contact
// @access  Public
exports.submitContactForm = async (req, res) => {
    try {
        const { name, email, phone, subject, message } = req.body;

        if (!name || !email || !message) {
            return res.status(400).json({
                success: false,
                error: 'Name, valid email, and message are required.'
            });
        }

        const cleanEmail = String(email).trim().toLowerCase();
        if (!validator.isEmail(cleanEmail)) {
            return res.status(400).json({
                success: false,
                error: 'Please provide a valid email address.'
            });
        }

        // Sanitize strings to avoid email header injection and spam abuse
        const cleanName = String(name).slice(0, 100).replace(/[\r\n]/g, ' ');
        const cleanSubject = String(subject || 'General Inquiry').slice(0, 100).replace(/[\r\n]/g, ' ');
        const cleanMessage = String(message).slice(0, 2000);
        const cleanPhone = phone ? String(phone).slice(0, 20) : '';

        // Create contact record
        const contact = await Contact.create({
            name: cleanName,
            email: cleanEmail,
            phone: cleanPhone,
            subject: cleanSubject,
            message: cleanMessage
        });

        runInBackground('contact form emails', async () => {
          // 1. Send Email to Admin (only if admin email is configured)
          if (process.env.EMAIL_USER) {
              try {
                  await sendEmail({
                      email: process.env.EMAIL_USER,
                      subject: `New Contact Inquiry: ${cleanSubject}`,
                      html: createContactAdminEmail(contact)
                  });
              } catch (adminMailError) {
                  console.error('Failed to send admin contact notification:', adminMailError);
              }
          }
  
          // 2. Send acknowledgment email to inquirer
          try {
              await sendEmail({
                  email: cleanEmail,
                  subject: 'Thank you for contacting {{GYM_NAME}}!',
                  html: createContactUserEmail(cleanName)
              });
          } catch (userMailError) {
              console.error('Failed to send user contact confirmation:', userMailError);
          }
        });

        res.status(201).json({
            success: true,
            data: contact,
            message: 'Your inquiry has been submitted successfully'
        });

    } catch (error) {
        res.status(400).json({
            success: false,
            error: error.message
        });
    }
};

const mongoose = require('mongoose');

const STATUSES = ['unread', 'read', 'replied', 'joined', 'closed'];
const SOURCES = ['website', 'walk-in', 'phone', 'instagram', 'referral', 'other'];
const clean = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// IST "end of today": follow-ups dated today or earlier are due
const endOfTodayIST = () => {
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    istNow.setUTCHours(23, 59, 59, 999);
    return new Date(istNow.getTime() - 5.5 * 3600 * 1000);
};

const countsByStatus = async () => {
    const [byStatus, due] = await Promise.all([
        Contact.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
        Contact.countDocuments({ followUpAt: { $ne: null, $lte: endOfTodayIST() }, status: { $nin: ['joined', 'closed'] } })
    ]);
    const counts = { all: 0, unread: 0, read: 0, replied: 0, joined: 0, closed: 0, followUpDue: due };
    for (const r of byStatus) {
        if (r._id in counts) counts[r._id] = r.n;
        counts.all += r.n;
    }
    return counts;
};

// @desc    List inquiries / leads (filter + search) with counts per status
// @route   GET /api/contact?status=unread|...|followup&source=&q=&limit=
// @access  Private (Admin)
exports.getInquiries = async (req, res) => {
    try {
        const filter = {};
        const { status, source } = req.query;
        if (status === 'followup') {
            filter.followUpAt = { $ne: null, $lte: endOfTodayIST() };
            filter.status = { $nin: ['joined', 'closed'] };
        } else if (STATUSES.includes(status)) {
            filter.status = status;
        } else if (status === 'open') {
            filter.status = { $nin: ['joined', 'closed'] };
        }
        if (SOURCES.includes(source)) filter.source = source;
        const q = clean(req.query.q, 60);
        if (q) {
            const rx = new RegExp(escapeRegex(q), 'i');
            filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { subject: rx }, { message: rx }];
        }
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);

        const [inquiries, counts] = await Promise.all([
            Contact.find(filter).sort(status === 'followup' ? { followUpAt: 1 } : { createdAt: -1 }).limit(limit).lean(),
            countsByStatus()
        ]);
        res.status(200).json({ success: true, data: inquiries, counts });
    } catch (error) {
        console.error('getInquiries:', error);
        res.status(500).json({ success: false, error: 'Failed to load inquiries' });
    }
};

// @desc    Badge counts for the admin sidebar
// @route   GET /api/contact/summary
// @access  Private (Admin)
exports.getInquirySummary = async (req, res) => {
    try {
        res.status(200).json({ success: true, data: await countsByStatus() });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load summary' });
    }
};

// @desc    Staff adds a walk-in / phone / Instagram lead
// @route   POST /api/contact/leads
// @access  Private (Admin)
exports.createLead = async (req, res) => {
    try {
        const name = clean(req.body.name, 100);
        const phone = clean(req.body.phone, 20).replace(/[^\d+\s-]/g, '');
        const email = clean(req.body.email, 120).toLowerCase();
        if (!name) return res.status(400).json({ success: false, error: 'Name is required.' });
        if (!phone && !email) return res.status(400).json({ success: false, error: 'Add a phone number or email so you can follow up.' });
        if (email && !validator.isEmail(email)) return res.status(400).json({ success: false, error: 'Please enter a valid email.' });
        const source = SOURCES.includes(req.body.source) && req.body.source !== 'website' ? req.body.source : 'walk-in';

        let followUpAt = null;
        if (req.body.followUpAt) {
            followUpAt = new Date(req.body.followUpAt);
            if (isNaN(followUpAt.getTime())) return res.status(400).json({ success: false, error: 'Invalid follow-up date.' });
        }

        const lead = await Contact.create({
            name,
            phone,
            email,
            source,
            subject: clean(req.body.subject, 100) || 'Membership inquiry',
            message: String(req.body.message || '').trim().slice(0, 2000) || '—',
            adminNote: String(req.body.adminNote || '').trim().slice(0, 1000),
            followUpAt,
            status: 'read' // staff already spoke to them
        });
        res.status(201).json({ success: true, data: lead });
    } catch (error) {
        console.error('createLead:', error);
        res.status(400).json({ success: false, error: error.message });
    }
};

// @desc    Update a lead's status / note / follow-up (only these fields are editable)
// @route   PUT /api/contact/:id
// @access  Private (Admin)
exports.updateInquiryStatus = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'Invalid inquiry id' });
        }
        const update = {};
        if (req.body.status !== undefined) {
            if (!STATUSES.includes(req.body.status)) return res.status(400).json({ success: false, error: 'Invalid status' });
            update.status = req.body.status;
        }
        if (req.body.adminNote !== undefined) update.adminNote = String(req.body.adminNote || '').trim().slice(0, 1000);
        if (req.body.followUpAt !== undefined) {
            if (req.body.followUpAt === null || req.body.followUpAt === '') {
                update.followUpAt = null;
            } else {
                const d = new Date(req.body.followUpAt);
                if (isNaN(d.getTime())) return res.status(400).json({ success: false, error: 'Invalid follow-up date' });
                update.followUpAt = d;
            }
        }
        if (Object.keys(update).length === 0) {
            return res.status(400).json({ success: false, error: 'Nothing to update' });
        }

        const contact = await Contact.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true });
        if (!contact) return res.status(404).json({ success: false, error: 'Inquiry not found' });
        res.status(200).json({ success: true, data: contact });
    } catch (error) {
        console.error('updateInquiryStatus:', error);
        res.status(400).json({ success: false, error: error.message });
    }
};

// @desc    Delete an inquiry
// @route   DELETE /api/contact/:id
// @access  Private (Admin)
exports.deleteInquiry = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'Invalid inquiry id' });
        }
        const contact = await Contact.findByIdAndDelete(req.params.id);
        if (!contact) return res.status(404).json({ success: false, error: 'Inquiry not found' });
        res.status(200).json({ success: true, data: {} });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};
