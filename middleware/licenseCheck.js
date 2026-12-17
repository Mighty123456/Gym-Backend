const licenseCheck = async (req, res, next) => {
    // DEVELOPMENT BYPASS: Always allow access without checking Super Admin
    return next();

    // eslint-disable-next-line no-unreachable
    try {
        // Loaded here (not at module top) so the bypassed check doesn't cost cold-start time
        const axios = require('axios');
        const licenseKey = process.env.LICENSE_KEY;

        if (!licenseKey) {
            return res.status(403).json({
                status: 'error',
                message: 'No License Key found. Please contact the SaaS provider.'
            });
        }

        // Call the Super Admin to verify the license
        // In production, you would use your hosted Super Admin URL
        const SUPER_ADMIN_URL = process.env.SUPER_ADMIN_URL || 'http://localhost:5000/api/gyms/verify';

        const response = await axios.post(SUPER_ADMIN_URL, { licenseKey });

        if (response.data && response.data.isValid) {
            // License is valid, proceed
            req.gymInfo = response.data; // Attach gym info to request
            next();
        } else {
            return res.status(403).json({
                status: 'error',
                message: response.data.message || 'Invalid License'
            });
        }
    } catch (error) {
        console.error('License Check Error:', error.response?.data?.message || error.message);
        return res.status(403).json({
            status: 'error',
            message: 'Subscription check failed. Access denied.',
            error: error.response?.data?.message || error.message
        });
    }
};

module.exports = licenseCheck;
