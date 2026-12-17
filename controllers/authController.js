const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { getBackendUrl } = require('../config/urls');
const bcrypt = require('bcryptjs');
const Admin = require('../models/Admin');
const { invalidateAdminCache } = require('../middleware/auth');
// Loaded on first use: pdfkit + fonts add ~0.8s to every serverless cold start
const generateReceipt = (...args) => require('../services/pdfService').generateReceipt(...args);
const User = require('../models/User');
const { sendEmail, createPaymentConfirmationEmail, createPasswordResetEmail, createPasswordResetOTPEmail } = require('../services/emailService');
const { sendWhatsAppText } = require('../services/whatsappService');
const { getPlanAmount, getPlanAmountAsync, getPlanDisplayName, planDurationLabel, getSettings } = require('../utils/formatters');
const { resolveEffectivePermissions } = require('../utils/permissions');

// Cache for storing failed login attempts
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_TIMEOUT = 15 * 60 * 1000; // 15 minutes

exports.login = async (req, res) => {
  try {
    const { password } = req.body;
    // Normalize so case variants share one lockout counter
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';

    // Check if email and password exist
    if (!email || !password) {
      return res.status(400).json({
        status: 'error',
        message: 'Please provide email and password'
      });
    }

    // Check for too many failed attempts
    const attempts = loginAttempts.get(email) || { count: 0, timestamp: Date.now() };
    if (attempts.count >= MAX_LOGIN_ATTEMPTS) {
      const timeElapsed = Date.now() - attempts.timestamp;
      if (timeElapsed < LOGIN_TIMEOUT) {
        return res.status(429).json({
          status: 'error',
          message: 'Too many failed attempts. Please try again later.'
        });
      } else {
        loginAttempts.delete(email);
      }
    }

    // Find admin and explicitly select the password field
    const admin = await Admin.findOne({ email }).select('+password');

    if (!admin) {
      // Increment failed attempts
      loginAttempts.set(email, {
        count: (attempts.count || 0) + 1,
        timestamp: Date.now()
      });

      return res.status(401).json({
        status: 'error',
        message: 'Incorrect email or password'
      });
    }

    // Compare passwords using the instance method
    const isPasswordCorrect = await admin.correctPassword(password, admin.password);

    if (!isPasswordCorrect) {
      // Increment failed attempts
      loginAttempts.set(email, {
        count: (attempts.count || 0) + 1,
        timestamp: Date.now()
      });

      return res.status(401).json({
        status: 'error',
        message: 'Incorrect email or password'
      });
    }

    // Disabled staff accounts can't sign in (checked after the password so it doesn't reveal accounts)
    if (admin.isActive === false) {
      return res.status(403).json({
        status: 'error',
        message: 'This staff account has been disabled. Contact the gym owner.'
      });
    }

    // Clear failed attempts on successful login
    loginAttempts.delete(email);
    Admin.updateOne({ _id: admin._id }, { $set: { lastLoginAt: new Date() } }).catch(() => {});

    // If everything ok, send token to client
    const token = jwt.sign(
      { id: admin._id, role: 'admin', tokenVersion: admin.tokenVersion || 0 },
      process.env.JWT_SECRET,
      {
        expiresIn: process.env.JWT_EXPIRES_IN || '24h'
      }
    );

    // Set token in HTTP-only cookie for better security
    const isProduction = process.env.NODE_ENV === 'production';
    res.cookie('token', token, {
      httpOnly: true,
      secure: isProduction, // Only send over HTTPS in production
      sameSite: isProduction ? 'none' : 'lax', // 'none' for cross-site requests in production
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
      domain: isProduction ? undefined : undefined, // Let browser set domain automatically
      path: '/'
    });

    // Also send token in response body for client-side storage
    const staffRole = ['receptionist', 'trainer'].includes(admin.role) ? admin.role : 'owner';
    const settingsDoc = await getSettings();
    const permissions = resolveEffectivePermissions({ ...admin.toObject(), role: staffRole }, settingsDoc);

    res.status(200).json({
      status: 'success',
      token,
      staff: {
        id: admin._id,
        name: admin.name || '',
        email: admin.email,
        role: staffRole,
        permissions
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      status: 'error',
      message: 'An error occurred during login'
    });
  }
};

exports.logout = async (req, res) => {
  try {
    if (req.user && req.user.id) {
      await Admin.findByIdAndUpdate(req.user.id, { $inc: { tokenVersion: 1 } });
      invalidateAdminCache(req.user.id);
    }
    const isProduction = process.env.NODE_ENV === 'production';
    res.clearCookie('token', {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      path: '/'
    });
    return res.status(200).json({
      status: 'success',
      message: 'Logged out successfully'
    });
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Failed to logout' });
  }
};

exports.verifyToken = async (req, res) => {
  // If the middleware passes, the token is valid
  res.status(200).json({
    status: 'success',
    message: 'Token is valid',
    staff: {
      id: req.user.id,
      name: req.user.name || '',
      role: req.user.staffRole || 'owner',
      permissions: req.user.permissions
    }
  });
};

// GET /api/auth/me: who is signed in (the panel uses the role to show / hide sections)
exports.me = async (req, res) => {
  try {
    const admin = await Admin.findById(req.user.id).select('name email role permissions').lean();
    if (!admin) return res.status(404).json({ status: 'error', message: 'Account not found' });
    const staffRole = ['receptionist', 'trainer'].includes(admin.role) ? admin.role : 'owner';
    const settingsDoc = await getSettings();
    const permissions = resolveEffectivePermissions({ ...admin, role: staffRole }, settingsDoc);
    res.status(200).json({
      status: 'success',
      data: { id: admin._id, name: admin.name || '', email: admin.email, role: staffRole, permissions }
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: 'Failed to load account' });
  }
};

exports.forgotPassword = async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';

    if (!email) {
      return res.status(400).json({
        status: 'error',
        message: 'Please provide your email address'
      });
    }

    // Find admin by email
    const admin = await Admin.findOne({ email: email.toLowerCase() });

    // Always return success message for security (don't reveal if email exists)
    if (!admin) {
      return res.status(200).json({
        status: 'success',
        message: 'If an account with that email exists, an OTP has been sent to your email.'
      });
    }

    // Respect an active lockout: requesting a fresh OTP must not reset the guess limit
    if (admin.otpLockUntil && admin.otpLockUntil > Date.now()) {
      const waitMinutes = Math.ceil((admin.otpLockUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        status: 'error',
        message: `Too many incorrect OTP attempts. Please try again in ${waitMinutes} minute(s).`
      });
    }

    // Generate cryptographically secure 6-digit OTP
    const otp = crypto.randomInt(100000, 1000000).toString();
    const hashedOTP = crypto.createHash('sha256').update(otp).digest('hex');

    // Save hashed OTP and expiration (10 minutes) and reset failed attempts
    admin.passwordResetOTP = hashedOTP;
    admin.passwordResetOTPExpires = Date.now() + 10 * 60 * 1000; // 10 minutes
    admin.otpFailedAttempts = 0; // safe: only reached when not locked
    admin.otpLockUntil = undefined;
    // Clear old token fields if they exist
    admin.passwordResetToken = undefined;
    admin.passwordResetExpires = undefined;
    await admin.save({ validateBeforeSave: false });

    try {
      // Send email with OTP (never log OTP value in production logs)
      console.log(`📧 Sending OTP email to admin: ${admin.email}`);

      await sendEmail({
        email: admin.email,
        subject: 'Password Reset OTP - {{GYM_NAME}} Admin',
        html: createPasswordResetOTPEmail(otp)
      });

      console.log(`✅ OTP email sent successfully to ${admin.email}`);

      res.status(200).json({
        status: 'success',
        message: 'OTP has been sent to your email. Please check your inbox.'
      });
    } catch (error) {
      // If email fails, clear the OTP
      admin.passwordResetOTP = undefined;
      admin.passwordResetOTPExpires = undefined;
      await admin.save({ validateBeforeSave: false });

      console.error('Error sending password reset OTP email:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Error sending email. Please try again later.'
      });
    }
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({
      status: 'error',
      message: 'An error occurred. Please try again later.'
    });
  }
};

exports.verifyOTP = async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const rawOtp = req.body?.otp;
    const otp = (typeof rawOtp === 'string' || typeof rawOtp === 'number') ? String(rawOtp).trim() : '';

    if (!email || !otp) {
      return res.status(400).json({
        status: 'error',
        message: 'Please provide email and OTP'
      });
    }

    // Find admin by email
    const admin = await Admin.findOne({ email: email.toLowerCase() });

    if (!admin) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid email or OTP'
      });
    }

    // Check if account is locked due to too many failed OTP attempts
    if (admin.otpLockUntil && admin.otpLockUntil > Date.now()) {
      const waitMinutes = Math.ceil((admin.otpLockUntil - Date.now()) / (60 * 1000));
      return res.status(429).json({
        status: 'error',
        message: `Too many failed attempts. Please try again after ${waitMinutes} minute(s) or request a new OTP.`
      });
    }

    // Check if OTP exists and is not expired
    if (!admin.passwordResetOTP || !admin.passwordResetOTPExpires || admin.passwordResetOTPExpires < Date.now()) {
      return res.status(400).json({
        status: 'error',
        message: 'OTP has expired or is invalid. Please request a new one.'
      });
    }

    // Hash the provided OTP to compare with stored OTP
    const hashedOTP = crypto.createHash('sha256').update(otp.toString().trim()).digest('hex');

    if (admin.passwordResetOTP !== hashedOTP) {
      // Increment failed attempts
      admin.otpFailedAttempts = (admin.otpFailedAttempts || 0) + 1;
      
      const MAX_ATTEMPTS = 5;
      if (admin.otpFailedAttempts >= MAX_ATTEMPTS) {
        // Invalidate current OTP and lock for 15 minutes
        admin.passwordResetOTP = undefined;
        admin.passwordResetOTPExpires = undefined;
        admin.otpLockUntil = Date.now() + 15 * 60 * 1000; // 15 mins
        await admin.save({ validateBeforeSave: false });
        return res.status(429).json({
          status: 'error',
          message: 'Too many incorrect OTP attempts. The OTP has been invalidated. Please request a new one after 15 minutes.'
        });
      }

      await admin.save({ validateBeforeSave: false });
      const remaining = MAX_ATTEMPTS - admin.otpFailedAttempts;
      return res.status(400).json({
        status: 'error',
        message: `Invalid OTP. ${remaining} attempt(s) remaining.`
      });
    }

    // OTP is valid - generate a temporary token for password reset
    const resetToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');

    // Save token, clear OTP and reset failed attempts
    admin.passwordResetToken = hashedToken;
    admin.passwordResetExpires = Date.now() + 10 * 60 * 1000; // 10 minutes
    admin.passwordResetOTP = undefined;
    admin.passwordResetOTPExpires = undefined;
    admin.otpFailedAttempts = 0; // safe: only reached when not locked
    admin.otpLockUntil = undefined;
    await admin.save({ validateBeforeSave: false });
    admin.passwordResetOTP = undefined;
    admin.passwordResetOTPExpires = undefined;

    await admin.save({ validateBeforeSave: false });

    res.status(200).json({
      status: 'success',
      message: 'OTP verified successfully',
      resetToken: resetToken // Send token to frontend for password reset
    });
  } catch (error) {
    console.error('Verify OTP error:', error);
    res.status(500).json({
      status: 'error',
      message: 'An error occurred. Please try again later.'
    });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    const { token } = req.params;
    const password = req.body?.password;

    if (typeof password !== 'string' || !password) {
      return res.status(400).json({
        status: 'error',
        message: 'Please provide a new password'
      });
    }

    if (typeof token !== 'string' || !token) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid or expired reset link'
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        status: 'error',
        message: 'Password must be at least 8 characters long'
      });
    }

    // Hash the token to compare with stored token
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    // Find admin with valid reset token
    const admin = await Admin.findOne({
      passwordResetToken: hashedToken,
      passwordResetExpires: { $gt: Date.now() }
    });

    if (!admin) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid or expired reset token'
      });
    }

    // Hash the new password
    const salt = await bcrypt.genSalt(10);
    admin.password = await bcrypt.hash(password, salt);

    // Clear all reset fields
    admin.passwordResetToken = undefined;
    admin.passwordResetExpires = undefined;
    admin.passwordResetOTP = undefined;
    admin.passwordResetOTPExpires = undefined;
    // Invalidate every existing session for this admin
    admin.tokenVersion = (admin.tokenVersion || 0) + 1;

    await admin.save();
    invalidateAdminCache(admin._id);

    res.status(200).json({
      status: 'success',
      message: 'Password has been reset successfully'
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({
      status: 'error',
      message: 'An error occurred. Please try again later.'
    });
  }
};

exports.approvePayment = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: 'User not found'
      });
    }

    // Generate receipt (now returns download endpoint URL)
    const receiptUrl = await generateReceipt(user);
    console.log('Generated Receipt URL:', receiptUrl);

    // Validate receiptUrl
    if (!receiptUrl || typeof receiptUrl !== 'string') {
      console.error('Invalid receiptUrl generated:', receiptUrl);
      throw new Error('Failed to generate receipt URL');
    }

    // Prepend base URL to create full download URL
    // Final fallback to production backend URL
    let emailBaseUrl = getBackendUrl();


    // Clean and validate the base URL
    emailBaseUrl = emailBaseUrl.trim();

    // Ensure it starts with http:// or https://
    if (!emailBaseUrl.startsWith('http://') && !emailBaseUrl.startsWith('https://')) {
      emailBaseUrl = `https://${emailBaseUrl}`;
    }

    // Remove trailing slashes
    emailBaseUrl = emailBaseUrl.replace(/\/+$/, '');

    // CRITICAL: Reject Vercel preview/deployment URLs that require authentication
    // Preview URLs have patterns like: project-xxx-username.vercel.app (with hash-like strings)
    // Production URLs are: project-name.vercel.app (simpler pattern)
    // Check if URL contains a long hash-like segment (7+ alphanumeric chars) which indicates preview URL
    const vercelPreviewPattern = /-[a-z0-9]{7,}-[a-z0-9-]+\.vercel\.app/i;
    if (vercelPreviewPattern.test(emailBaseUrl)) {
      console.error('❌ BLOCKED: Attempted to use Vercel preview URL for email:', emailBaseUrl);
      console.error('   Preview URLs require authentication and cannot be used in emails');
      console.error('   Falling back to production URL');
      // emailBaseUrl = 'https://gym-backend-ten-kappa.vercel.app'; // Old Vercel URL
      emailBaseUrl = 'https://star-gym-backend.vercel.app'; // New Vercel URL
    }

    // Ensure receiptUrl starts with / if it doesn't already
    const normalizedReceiptUrl = receiptUrl.startsWith('/') ? receiptUrl : `/${receiptUrl}`;

    // Construct final URL
    const fullReceiptUrl = `${emailBaseUrl}${normalizedReceiptUrl}`;

    // Validate the final URL
    try {
      new URL(fullReceiptUrl); // This will throw if URL is invalid
      console.log('✅ Valid Final Receipt URL for email:', fullReceiptUrl);
    } catch (urlError) {
      console.error('❌ Invalid URL constructed:', fullReceiptUrl);
      console.error('Base URL:', emailBaseUrl);
      console.error('Receipt path:', normalizedReceiptUrl);
      throw new Error(`Invalid receipt URL: ${fullReceiptUrl}`);
    }

    console.log('Base URL used:', emailBaseUrl);
    console.log('Receipt path:', normalizedReceiptUrl);

    // Ensure membershipHistory exists and append confirmed entry for revenue tracking
    if (!user.membershipHistory) {
      user.membershipHistory = [];
    }

    const planAmount = await getPlanAmountAsync(user.plan);

    user.membershipHistory.push({
      type: 'join',
      date: new Date(),
      duration: planDurationLabel(user.plan) || '1', // "15d" for day plans (was "null")
      amount: planAmount,
      paymentMode: user.paymentMethod,
      plan: user.plan,
      paymentStatus: 'confirmed'
    });

    // Update user payment status
    user.paymentStatus = 'confirmed';
    await user.save();

    // Send confirmation email
    await sendEmail({
      email: user.email,
      subject: 'Payment Confirmed - {{GYM_NAME}} Membership',
      html: createPaymentConfirmationEmail(user, fullReceiptUrl)
    });
    // WhatsApp confirmation
    try {
      const text = `Payment confirmed for your {{GYM_NAME}} ${user.plan} plan. Start: ${new Date(user.startDate).toLocaleDateString('en-GB')}, End: ${new Date(user.endDate).toLocaleDateString('en-GB')}. Receipt: ${fullReceiptUrl}`;
      await sendWhatsAppText({ phone: user.phone, message: text });
    } catch (waError) {
      console.error('WhatsApp payment confirm error:', waError);
    }

    res.status(200).json({
      status: 'success',
      message: 'Payment approved successfully',
      receiptUrl
    });
  } catch (error) {
    console.error('Error approving payment:', error);
    res.status(500).json({
      status: 'error',
      message: 'Error approving payment'
    });
  }
}; 