const mongoose = require('mongoose');
const PTPackage = require('../models/PTPackage');
const Admin = require('../models/Admin');
const User = require('../models/User');

exports.listPackages = async (req, res) => {
  try {
    const query = {};
    if (req.user && req.user.staffRole === 'trainer') {
      query.trainer = req.user.id;
    } else if (req.query.trainerId && mongoose.Types.ObjectId.isValid(req.query.trainerId)) {
      query.trainer = req.query.trainerId;
    }
    if (req.query.userId && mongoose.Types.ObjectId.isValid(req.query.userId)) {
      query.user = req.query.userId;
    }
    if (req.query.status && ['active', 'completed', 'cancelled'].includes(req.query.status)) {
      query.status = req.query.status;
    }

    const items = await PTPackage.find(query)
      .populate('user', 'name phone plan')
      .populate('trainer', 'name email')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    res.json({ status: 'success', data: items });
  } catch (err) {
    console.error('listPackages error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to load PT packages' });
  }
};

exports.createPackage = async (req, res) => {
  try {
    const { userId, trainerId, packageName, totalSessions, price, commissionPct, paymentMode } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ status: 'error', message: 'Valid member is required' });
    }
    if (!mongoose.Types.ObjectId.isValid(trainerId)) {
      return res.status(400).json({ status: 'error', message: 'Valid trainer is required' });
    }
    const sessions = Number(totalSessions);
    const amount = Number(price);
    const comm = commissionPct === undefined || commissionPct === '' ? 40 : Number(commissionPct);
    if (!Number.isInteger(sessions) || sessions < 1) {
      return res.status(400).json({ status: 'error', message: 'Total sessions must be at least 1' });
    }
    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ status: 'error', message: 'Price must be 0 or greater' });
    }
    if (!Number.isFinite(comm) || comm < 0 || comm > 100) {
      return res.status(400).json({ status: 'error', message: 'Commission % must be between 0 and 100' });
    }

    const [member, trainer] = await Promise.all([
      User.exists({ _id: userId, isDeleted: { $ne: true } }),
      Admin.exists({ _id: trainerId, role: 'trainer', isActive: { $ne: false } }),
    ]);
    if (!member) return res.status(404).json({ status: 'error', message: 'Member not found' });
    if (!trainer) return res.status(404).json({ status: 'error', message: 'Active trainer not found' });

    const doc = await PTPackage.create({
      user: userId,
      trainer: trainerId,
      packageName: String(packageName || `${sessions} Sessions PT`).trim().slice(0, 100),
      totalSessions: sessions,
      price: amount,
      commissionPct: comm,
      paymentMode: paymentMode === 'online' ? 'online' : 'cash',
    });

    const populated = await PTPackage.findById(doc._id)
      .populate('user', 'name phone plan')
      .populate('trainer', 'name email')
      .lean();

    res.status(201).json({ status: 'success', data: populated });
  } catch (err) {
    console.error('createPackage error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to create PT package' });
  }
};

exports.punchSession = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid package ID' });
    }

    const filter = {
      _id: id,
      status: 'active',
      $expr: { $lt: ['$usedSessions', '$totalSessions'] },
    };
    if (req.user && req.user.staffRole === 'trainer') {
      filter.trainer = req.user.id;
    }

    const updated = await PTPackage.findOneAndUpdate(
      filter,
      {
        $inc: { usedSessions: 1 },
        $push: {
          sessionsLog: {
            punchedAt: new Date(),
            punchedBy: req.user.id,
            note: String(req.body?.note || '').trim().slice(0, 200),
          },
        },
      },
      { new: true }
    );

    if (!updated) {
      return res.status(400).json({ status: 'error', message: 'Package not found, already completed, or not assigned to you.' });
    }

    if (updated.usedSessions >= updated.totalSessions && updated.status !== 'completed') {
      updated.status = 'completed';
      await updated.save();
    }

    const populated = await PTPackage.findById(updated._id)
      .populate('user', 'name phone plan')
      .populate('trainer', 'name email')
      .lean();

    res.json({ status: 'success', data: populated });
  } catch (err) {
    console.error('punchSession error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to punch PT session' });
  }
};

exports.getCommissionSummary = async (req, res) => {
  try {
    const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
    const month = req.query.month !== undefined ? Number(req.query.month) : nowIst.getUTCMonth();
    const year = req.query.year !== undefined ? Number(req.query.year) : nowIst.getUTCFullYear();

    const startUtc = new Date(Date.UTC(year, month, 1) - 5.5 * 3600 * 1000);
    const endUtc = new Date(Date.UTC(year, month + 1, 1) - 5.5 * 3600 * 1000);

    const rows = await PTPackage.aggregate([
      { $match: { status: { $ne: 'cancelled' }, startedAt: { $gte: startUtc, $lt: endUtc } } },
      {
        $group: {
          _id: '$trainer',
          packagesSold: { $sum: 1 },
          totalRevenue: { $sum: '$price' },
          totalCommission: { $sum: { $divide: [{ $multiply: ['$price', '$commissionPct'] }, 100] } },
          sessionsUsed: { $sum: '$usedSessions' },
        },
      },
    ]);

    const trainerIds = rows.map((r) => r._id);
    const trainers = await Admin.find({ _id: { $in: trainerIds } }).select('name email').lean();
    const tMap = new Map(trainers.map((t) => [String(t._id), t]));

    const data = rows.map((r) => {
      const t = tMap.get(String(r._id));
      return {
        trainerId: r._id,
        trainerName: t?.name || t?.email || 'Trainer',
        packagesSold: r.packagesSold,
        totalRevenue: Math.round(r.totalRevenue),
        totalCommission: Math.round(r.totalCommission),
        sessionsUsed: r.sessionsUsed,
      };
    }).sort((a, b) => b.totalCommission - a.totalCommission);

    res.json({ status: 'success', month, year, data });
  } catch (err) {
    console.error('getCommissionSummary error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to load commission summary' });
  }
};

exports.deletePackage = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid package ID' });
    }
    const deleted = await PTPackage.findByIdAndDelete(id);
    if (!deleted) return res.status(404).json({ status: 'error', message: 'Package not found' });
    res.json({ status: 'success', message: 'PT package deleted' });
  } catch (err) {
    console.error('deletePackage error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to delete PT package' });
  }
};
