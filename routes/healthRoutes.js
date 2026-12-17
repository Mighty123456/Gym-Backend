const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');

router.get('/', async (req, res) => {
  try {
    const isDbConnected = mongoose.connection.readyState === 1;
    const memory = process.memoryUsage();

    res.json({
      status: isDbConnected ? 'success' : 'degraded',
      message: isDbConnected ? 'System is healthy' : 'Database connection degraded',
      checks: {
        api: true,
        database: isDbConnected,
        uptimeSeconds: Math.floor(process.uptime()),
        memory: {
          rssMb: Math.round((memory.rss / 1024 / 1024) * 100) / 100,
          heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 100) / 100
        },
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('Health check error:', error);
    res.status(500).json({
      status: 'error',
      message: 'Health check failed',
      error: error.message
    });
  }
});

module.exports = router; 