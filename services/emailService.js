const nodemailer = require('nodemailer');
const { getBranding, fillBrandTokens } = require('../utils/branding');
const { formatIndianPrice, getPlanAmount, getPlanDisplayName } = require('../utils/formatters');

// Helper to escape untrusted user strings inserted into HTML emails
const escapeHtml = (str) => {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
};

// Check if credentials are present
if (!process.env.EMAIL_USER || !process.env.EMAIL_PASSWORD) {
  console.warn('⚠️ WARNING: EMAIL_USER or EMAIL_PASSWORD environment variables are missing!');
}

const emailPort = parseInt(process.env.EMAIL_PORT || '465', 10);
const isSecure = emailPort === 465;

// The transporter is created on the first email, not at import time. Previously every cold
// start (even for read-only endpoints) built it AND ran transporter.verify(), opening an
// SMTP TLS connection that nothing used.
let transporter = null;
const getTransporter = () => {
  if (!transporter) {
    console.log(`Setting up email transporter: Host=${process.env.EMAIL_HOST}, Port=${emailPort}, Secure=${isSecure}`);
    transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST || 'smtp.gmail.com',
      port: emailPort,
      secure: isSecure, // true for 465, false for other ports
      auth: {
        user: (process.env.EMAIL_USER || '').trim(),
        pass: (process.env.EMAIL_PASSWORD || '').trim()
      },
      tls: {
        // Enable strict certificate checking
        rejectUnauthorized: true
      }
    });
  }
  return transporter;
};

// Optional SMTP self-test for long-running servers / debugging only (never on serverless)
if (process.env.SMTP_VERIFY_ON_START === 'true' && !process.env.VERCEL) {
  getTransporter().verify((error) => {
    if (error) console.error('SMTP Connection Error:', error);
    else console.log('SMTP Server is ready to send emails');
  });
}

// Template for registration confirmation
const createRegistrationEmail = (user) => {
  const safeName = escapeHtml(user.name);
  const amount = getPlanAmount(user.plan);
  const planName = escapeHtml(getPlanDisplayName(user.plan));
  const formattedAmount = formatIndianPrice(amount);

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Welcome to {{GYM_NAME}}</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
      <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">Welcome to {{GYM_NAME}}! 💪</h1>
          <p style="color: #666; margin-top: 10px;">Your fitness journey begins here</p>
        </div>

        <div style="margin-bottom: 30px;">
          <p style="color: #444; font-size: 16px;">Dear ${safeName},</p>
          <p style="color: #444; line-height: 1.5;">Thank you for registering with {{GYM_NAME}}! We're excited to have you join our fitness family. Your registration has been successfully received and is pending approval.</p>
        </div>

        <div style="background-color: #f5f5f5; padding: 20px; border-radius: 8px; margin-bottom: 30px;">
          <h2 style="color: #333; margin-top: 0; font-size: 18px;">Membership Details</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; color: #666;">Plan Selected:</td>
              <td style="padding: 8px 0; color: #333; font-weight: bold;">${planName}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #666;">Amount to Pay:</td>
              <td style="padding: 8px 0; color: #333; font-weight: bold;">${formattedAmount}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #666;">Start Date:</td>
              <td style="padding: 8px 0; color: #333; font-weight: bold;">${new Date(user.startDate).toLocaleDateString('en-GB')}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #666;">End Date:</td>
              <td style="padding: 8px 0; color: #333; font-weight: bold;">${new Date(user.endDate).toLocaleDateString('en-GB')}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #666;">Payment Status:</td>
              <td style="padding: 8px 0; color: #ff9800; font-weight: bold;">Pending</td>
            </tr>
          </table>
        </div>

        <div style="background-color: #fff3e0; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
          <p style="color: #f57c00; margin: 0;">⚠️ Important Note:</p>
          <p style="color: #666; margin: 10px 0 0 0;">Your membership will be activated once the payment is confirmed by our admin team.</p>
        </div>

        <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
          <p style="color: #666; margin-bottom: 5px;">Need help? Contact us:</p>
          <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
          <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
          <p style="color: #666; margin: 5px 0;">📧 Email: {{GYM_EMAIL}}</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Template for payment confirmation
const createPaymentConfirmationEmail = (user, receiptUrl) => {
  const safeName = escapeHtml(user.name);
  const latestHistory = (user.membershipHistory || [])
    .filter(h => h.paymentStatus === 'confirmed' || h.paymentStatus === 'pending')
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())[0];

  const amount = latestHistory ? latestHistory.amount : getPlanAmount(user.plan);
  const planName = escapeHtml(getPlanDisplayName(user.plan));
  const formattedAmount = formatIndianPrice(amount);

  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Official Payment Confirmation & Tax Receipt - {{GYM_NAME}}</title>
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #0f172a; padding: 24px 12px; color: #1e293b;">
      <div style="background-color: #ffffff; border-radius: 20px; overflow: hidden; box-shadow: 0 20px 40px rgba(0,0,0,0.3); border: 1px solid #e2e8f0;">
        
        <div style="background: linear-gradient(135deg, #090d16 0%, #1e293b 100%); padding: 36px 24px; text-align: center; border-bottom: 3px solid #eab308;">
          <div style="display: inline-block; padding: 6px 16px; background: rgba(234, 179, 8, 0.15); border: 1px solid rgba(234, 179, 8, 0.4); border-radius: 100px; color: #facc15; font-size: 11px; font-weight: 800; letter-spacing: 0.15em; text-transform: uppercase; margin-bottom: 12px;">
            Official Receipt & Tax Invoice
          </div>
          <h1 style="color: #ffffff; font-size: 26px; font-weight: 900; margin: 0 0 6px 0; letter-spacing: -0.02em;">{{GYM_NAME_UPPER}}</h1>
          <p style="color: #94a3b8; font-size: 13px; margin: 0; font-weight: 500;">Premium Fitness & Wellness Center</p>
        </div>

        <div style="padding: 32px 28px 20px 28px;">
          <div style="display: flex; align-items: center; margin-bottom: 16px;">
            <span style="font-size: 24px; margin-right: 8px;">⭐</span>
            <h2 style="font-size: 20px; font-weight: 800; color: #0f172a; margin: 0;">Payment Confirmed, ${safeName}!</h2>
          </div>
          <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0;">
            We have successfully received and verified your membership dues. Your workout account is now <strong>Active & Confirmed</strong>. Below is your official transaction summary:
          </p>
        </div>

        <div style="padding: 0 28px 24px 28px;">
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 16px; padding: 20px;">
            <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
              <tr style="border-bottom: 1px solid #e2e8f0;">
                <td style="padding: 10px 0; color: #64748b; font-weight: 500;">Member Name</td>
                <td style="padding: 10px 0; color: #0f172a; font-weight: 700; text-align: right;">${safeName}</td>
              </tr>
              <tr style="border-bottom: 1px solid #e2e8f0;">
                <td style="padding: 10px 0; color: #64748b; font-weight: 500;">Membership Plan</td>
                <td style="padding: 10px 0; color: #0f172a; font-weight: 700; text-align: right;">${planName}</td>
              </tr>
              <tr style="border-bottom: 1px solid #e2e8f0;">
                <td style="padding: 10px 0; color: #64748b; font-weight: 500;">Valid Period</td>
                <td style="padding: 10px 0; color: #0f172a; font-weight: 600; text-align: right;">${new Date(user.startDate).toLocaleDateString('en-GB')} ➔ ${new Date(user.endDate).toLocaleDateString('en-GB')}</td>
              </tr>
              <tr style="border-bottom: 1px solid #e2e8f0;">
                <td style="padding: 10px 0; color: #64748b; font-weight: 500;">Payment Mode</td>
                <td style="padding: 10px 0; color: #0f172a; font-weight: 700; text-align: right; text-transform: uppercase;">${user.paymentMethod || 'Online'}</td>
              </tr>
              <tr style="border-bottom: 1px solid #e2e8f0;">
                <td style="padding: 10px 0; color: #64748b; font-weight: 500;">Payment Status</td>
                <td style="padding: 10px 0; color: #16a34a; font-weight: 800; text-align: right; text-transform: uppercase;">● CONFIRMED</td>
              </tr>
              <tr>
                <td style="padding: 14px 0 4px 0; color: #0f172a; font-size: 15px; font-weight: 800;">TOTAL AMOUNT PAID</td>
                <td style="padding: 14px 0 4px 0; color: #eab308; font-size: 20px; font-weight: 900; text-align: right;">${formattedAmount}</td>
              </tr>
            </table>
          </div>
        </div>

        ${receiptUrl && receiptUrl.trim() ? `
        <div style="padding: 0 28px 28px 28px; text-align: center;">
          <div style="background: linear-gradient(180deg, #ffffff 0%, #f8fafc 100%); border: 2px dashed #cbd5e1; border-radius: 16px; padding: 24px;">
            <h3 style="margin: 0 0 6px 0; color: #0f172a; font-size: 16px; font-weight: 800;">Official Tax Invoice & Receipt (PDF)</h3>
            <p style="color: #64748b; font-size: 12px; margin: 0 0 16px 0;">Keep this verified digital PDF receipt for your tax and corporate reimbursement records.</p>
            <a href="${receiptUrl.replace(/"/g, '&quot;')}" 
               target="_blank"
               rel="noopener noreferrer"
               style="display: inline-block; background: #eab308; color: #000000; padding: 14px 32px; text-decoration: none; border-radius: 12px; font-weight: 900; font-size: 14px; letter-spacing: 0.05em; text-transform: uppercase; box-shadow: 0 10px 25px rgba(234, 179, 8, 0.35);">
              📥 Download Tax Receipt (PDF)
            </a>
          </div>
        </div>
        ` : ''}

        <div style="background-color: #090d16; padding: 28px 24px; text-align: center; color: #64748b; font-size: 12px; line-height: 1.6;">
          <p style="color: #f8fafc; font-weight: 700; margin: 0 0 4px 0; font-size: 13px;">{{GYM_NAME_UPPER}}</p>
          <p style="margin: 0;">📍 {{GYM_ADDRESS}}</p>
          <p style="margin: 4px 0 0 0;">📞 Helpline: {{GYM_PHONE}} | ✉️ {{GYM_EMAIL}}</p>
          <div style="margin-top: 16px; padding-top: 16px; border-top: 1px solid #1e293b; color: #475569; font-size: 11px;">
            This is an automated system receipt. No physical signature is required.
          </div>
        </div>

      </div>
    </body>
    </html>
  `;
};

const sendEmail = async (options) => {
  try {
    console.log('Attempting to send email to:', options.email);
    console.log('Using SMTP settings:', {
      host: process.env.EMAIL_HOST,
      port: process.env.EMAIL_PORT,
      user: process.env.EMAIL_USER
    });

    // White-label: templates use {{GYM_*}} placeholders, filled from Admin Settings here
    const brand = await getBranding();
    const fill = (str) => fillBrandTokens(str, brand);
    const senderName = brand.name.replace(/["<>]/g, '');

    const mailOptions = {
      from: `"${senderName}" <${process.env.EMAIL_USER}>`,
      to: options.email,
      subject: fill(options.subject),
      text: fill(options.text || 'Official Payment Receipt & Tax Invoice from {{GYM_NAME}}.'),
      html: fill(options.customEmail || options.html)
    };

    const info = await getTransporter().sendMail(mailOptions);
    console.log('Email sent successfully:', info.messageId);
    return info;
  } catch (error) {
    console.error('Email sending failed:', {
      error: error.message,
      code: error.code,
      command: error.command,
      response: error.response
    });
    throw new Error(`Failed to send email: ${error.message}`);
  }
};

// Template for password reset OTP
const createPasswordResetOTPEmail = (otp) => {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Password Reset OTP - {{GYM_NAME}} Admin</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
      <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">Password Reset OTP 🔐</h1>
          <p style="color: #666; margin-top: 10px;">{{GYM_NAME}} Admin Panel</p>
        </div>

        <div style="margin-bottom: 30px;">
          <p style="color: #444; font-size: 16px;">Hello,</p>
          <p style="color: #444; line-height: 1.5;">You requested to reset your password for your {{GYM_NAME}} admin account. Use the OTP below to verify your identity:</p>
        </div>

        <div style="text-align: center; margin: 30px 0; padding: 30px; background: linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%); border-radius: 15px;">
          <p style="color: #fff; margin: 0 0 15px 0; font-size: 14px; font-weight: bold; text-transform: uppercase; letter-spacing: 2px;">Your OTP Code</p>
          <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; display: inline-block; min-width: 200px;">
            <p style="color: #f59e0b; margin: 0; font-size: 36px; font-weight: bold; letter-spacing: 8px; font-family: 'Courier New', monospace;">${otp}</p>
          </div>
        </div>

        <div style="background-color: #fff3e0; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
          <p style="color: #f57c00; margin: 0; font-weight: bold;">⚠️ Important:</p>
          <ul style="color: #666; margin: 10px 0 0 0; padding-left: 20px;">
            <li>This OTP will expire in 10 minutes</li>
            <li>If you didn't request this, please ignore this email</li>
            <li>For security, never share this OTP with anyone</li>
            <li>Enter this OTP on the password reset page to continue</li>
          </ul>
        </div>

        <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
          <p style="color: #666; margin-bottom: 5px;">Need help? Contact us:</p>
          <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
          <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
          <p style="color: #666; margin: 5px 0;">📧 Email: {{GYM_EMAIL}}</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Template for Contact Form (Admin Notification)
const createContactAdminEmail = (contact) => {
  const safeName = escapeHtml(contact.name);
  const safeEmail = escapeHtml(contact.email);
  const safePhone = escapeHtml(contact.phone);
  const safeSubject = escapeHtml(contact.subject);
  const safeMessage = escapeHtml(contact.message);

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>New Inquiry Received</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f4f4f4; padding: 20px;">
      <div style="background-color: #ffffff; padding: 30px; border-radius: 10px; border-top: 5px solid #fbbf24;">
        <h2 style="color: #333; border-bottom: 2px solid #eee; padding-bottom: 10px;">New Inquiry from Contact Form</h2>
        
        <table style="width: 100%; border-collapse: collapse; margin-top: 20px;">
          <tr>
            <td style="padding: 10px 0; color: #666; font-weight: bold; width: 30%;">Name:</td>
            <td style="padding: 10px 0; color: #333;">${safeName}</td>
          </tr>
          <tr>
            <td style="padding: 10px 0; color: #666; font-weight: bold;">Email:</td>
            <td style="padding: 10px 0; color: #333;">${safeEmail}</td>
          </tr>
          <tr>
            <td style="padding: 10px 0; color: #666; font-weight: bold;">Phone:</td>
            <td style="padding: 10px 0; color: #333;">${safePhone}</td>
          </tr>
          <tr>
            <td style="padding: 10px 0; color: #666; font-weight: bold;">Subject:</td>
            <td style="padding: 10px 0; color: #333;">${safeSubject}</td>
          </tr>
        </table>

        <div style="margin-top: 30px; padding: 20px; background-color: #f9f9f9; border-radius: 5px; border-left: 4px solid #fbbf24;">
          <h3 style="margin-top: 0; color: #333;">Message:</h3>
          <p style="color: #555; line-height: 1.6; white-space: pre-line;">${safeMessage}</p>
        </div>

        <div style="margin-top: 30px; text-align: center; color: #999; font-size: 12px;">
          Received on: ${new Date().toLocaleString()}
        </div>
      </div>
    </body>
    </html>
  `;
};

// Template for Contact Form (User Thank You)
const createContactUserEmail = (name) => {
  const safeName = escapeHtml(name);
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Thank you for contacting {{GYM_NAME}}</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f4f4f4; padding: 20px;">
      <div style="background-color: #ffffff; padding: 30px; border-radius: 10px; border-top: 5px solid #fbbf24; text-align: center;">
        <h1 style="color: #fbbf24;">Thank You! 💪</h1>
        <p style="color: #444; font-size: 18px;">Hi ${safeName},</p>
        <p style="color: #666; line-height: 1.6;">We have received your message and appreciate you reaching out to <strong>{{GYM_NAME}}</strong>. Our team is currently reviewing your inquiry and will get back to you as soon as possible (usually within 24 hours).</p>
        
        <div style="margin: 30px 0; padding: 20px; border: 1px dashed #ddd; color: #888;">
          Stay motivated and keep shining!
        </div>

        <div style="text-align: left; border-top: 1px solid #eee; padding-top: 20px; margin-top: 20px;">
          <p style="margin: 0; font-weight: bold; color: #333;">Best Regards,</p>
          <p style="margin: 5px 0 0 0; color: #fbbf24; font-weight: bold;">The {{GYM_NAME}} Team</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Template for store payment balance notification
const createStoreBalanceEmail = (sale, customerName) => {
  const safeName = escapeHtml(customerName);
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Payment Received - {{GYM_NAME}} Store</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
      <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">Payment Received! 🛍️</h1>
          <p style="color: #666; margin-top: 10px;">{{GYM_NAME}} Store Order Update</p>
        </div>

        <div style="margin-bottom: 30px;">
          <p style="color: #444; font-size: 16px;">Dear ${safeName},</p>
          <p style="color: #444; line-height: 1.5;">We have received your payment for your recent order at {{GYM_NAME}} Store. Here is your current balance information:</p>
        </div>

        <div style="background-color: #f5f5f5; padding: 20px; border-radius: 8px; margin-bottom: 30px;">
          <h2 style="color: #333; margin-top: 0; font-size: 18px;">Order & Payment Summary</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; color: #666;">Total Order Amount:</td>
              <td style="padding: 8px 0; color: #333; font-weight: bold;">₹${sale.totalAmount.toLocaleString()}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #666;">Total Amount Paid:</td>
              <td style="padding: 8px 0; color: #4caf50; font-weight: bold;">₹${sale.paidAmount.toLocaleString()}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #666; border-top: 1px solid #ddd;">Remaining Balance:</td>
              <td style="padding: 8px 0; color: #f44336; font-weight: bold; border-top: 1px solid #ddd; font-size: 18px;">₹${sale.balanceAmount.toLocaleString()}</td>
            </tr>
          </table>
        </div>

        <div style="background-color: #fff3e0; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
          <p style="color: #f57c00; margin: 0; font-weight: bold;">⚠️ Action Required:</p>
          <p style="color: #666; margin: 10px 0 0 0;">Please ensure the remaining balance of <strong>₹${sale.balanceAmount.toLocaleString()}</strong> is cleared at your earliest convenience to maintain your official professional standing.</p>
        </div>

        <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
          <p style="color: #666; margin-bottom: 5px;">{{GYM_NAME}} Store Management</p>
          <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
          <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Template for store purchase success (full payment)
const createStorePurchaseSuccessEmail = (sale, customerName) => {
  const safeName = escapeHtml(customerName);
  const items = Array.isArray(sale?.items) ? sale.items : [];
  const itemsList = items.map(item => {
    const pName = escapeHtml(item?.product?.name || item?.productName || 'Product');
    const qty = item?.quantity || 1;
    const price = (item?.priceAtSale || 0) * qty;
    return `
    <tr>
      <td style="padding: 8px 0; color: #444;">${pName}</td>
      <td style="padding: 8px 0; color: #444; text-align: center;">x${qty}</td>
      <td style="padding: 8px 0; color: #333; font-weight: bold; text-align: right;">₹${price.toLocaleString('en-IN')}</td>
    </tr>
  `;
  }).join('');

  const paidAmount = (sale?.paidAmount || sale?.totalAmount || 0).toLocaleString('en-IN');
  const paymentMode = escapeHtml((sale?.paymentMode || 'cash').toUpperCase());

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Payment Successful - {{GYM_NAME}} Store</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
      <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
        <div style="text-align: center; margin-bottom: 30px;">
          <div style="background-color: #e8f5e9; width: 60px; height: 60px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 15px;">
            <span style="font-size: 30px; line-height: 60px;">✅</span>
          </div>
          <h1 style="color: #2e7d32; margin: 0;">Payment Successful! 🎉</h1>
          <p style="color: #666; margin-top: 10px;">Thank you for your purchase at {{GYM_NAME}} Store</p>
        </div>

        <div style="margin-bottom: 30px;">
          <p style="color: #444; font-size: 16px;">Dear ${safeName},</p>
          <p style="color: #444; line-height: 1.5;">Great news! Your payment for the order has been successfully completed. Your order is now being processed.</p>
        </div>

        <div style="background-color: #f9fafb; padding: 20px; border-radius: 8px; margin-bottom: 30px; border: 1px solid #e5e7eb;">
          <h2 style="color: #374151; margin-top: 0; font-size: 16px; border-bottom: 1px solid #e5e7eb; padding-bottom: 10px;">Order Details</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <thead>
              <tr style="border-bottom: 1px solid #edf2f7;">
                <th style="text-align: left; padding: 8px 0; color: #666; font-size: 13px;">Item</th>
                <th style="text-align: center; padding: 8px 0; color: #666; font-size: 13px;">Qty</th>
                <th style="text-align: right; padding: 8px 0; color: #666; font-size: 13px;">Price</th>
              </tr>
            </thead>
            <tbody>
              ${itemsList}
            </tbody>
            <tfoot>
              <tr style="border-top: 2px solid #e5e7eb;">
                <td colspan="2" style="padding: 15px 0 5px; color: #374151; font-weight: bold;">Total Amount Paid:</td>
                <td style="padding: 15px 0 5px; color: #2e7d32; font-weight: bold; text-align: right; font-size: 18px;">₹${paidAmount}</td>
              </tr>
              <tr>
                <td colspan="2" style="padding: 0; color: #6b7280; font-size: 12px;">Payment Method:</td>
                <td style="padding: 0; color: #6b7280; font-size: 12px; text-align: right;">${paymentMode}</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div style="background-color: #f0f7ff; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
          <p style="color: #1e40af; margin: 0; font-weight: bold;">📦 What's Next?</p>
          <p style="color: #1e40af; margin: 10px 0 0 0; font-size: 14px;">Your items will be ready for pickup at the gym reception. Please show this email to the desk manager to collect your products.</p>
        </div>

        <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
          <p style="color: #666; margin-bottom: 5px; font-weight: bold;">{{GYM_NAME}}</p>
          <p style="color: #9ca3af; font-size: 12px; margin: 0;">{{GYM_ADDRESS}}</p>
          <p style="color: #9ca3af; font-size: 12px; margin: 5px 0;">Customer Support: {{GYM_PHONE}}</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Template for password reset (legacy - kept for backward compatibility)
const createPasswordResetEmail = (resetURL) => {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Password Reset - {{GYM_NAME}} Admin</title>
    </head>
    <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f8f8f8; padding: 20px;">
      <div style="background-color: #ffffff; padding: 20px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">Password Reset Request 🔐</h1>
          <p style="color: #666; margin-top: 10px;">{{GYM_NAME}} Admin Panel</p>
        </div>

        <div style="margin-bottom: 30px;">
          <p style="color: #444; font-size: 16px;">Hello,</p>
          <p style="color: #444; line-height: 1.5;">You requested to reset your password for your {{GYM_NAME}} admin account. Click the button below to reset your password:</p>
        </div>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${resetURL}" 
             style="display: inline-block; background: linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%); color: white; padding: 14px 35px; text-decoration: none; border-radius: 25px; font-weight: bold; font-size: 16px; box-shadow: 0 4px 15px rgba(251, 191, 36, 0.4);">
            Reset Password
          </a>
        </div>

        <div style="background-color: #fff3e0; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
          <p style="color: #f57c00; margin: 0; font-weight: bold;">⚠️ Important:</p>
          <ul style="color: #666; margin: 10px 0 0 0; padding-left: 20px;">
            <li>This link will expire in 10 minutes</li>
            <li>If you didn't request this, please ignore this email</li>
            <li>For security, never share this link with anyone</li>
          </ul>
        </div>

        <div style="background-color: #f5f5f5; padding: 15px; border-radius: 8px; margin-bottom: 30px;">
          <p style="color: #666; margin: 0; font-size: 14px;">If the button doesn't work, copy and paste this link into your browser:</p>
          <p style="color: #333; margin: 10px 0 0 0; font-size: 12px; word-break: break-all;">${resetURL}</p>
        </div>

        <div style="text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee;">
          <p style="color: #666; margin-bottom: 5px;">Need help? Contact us:</p>
          <p style="color: #666; margin: 0;">📍 Address: {{GYM_ADDRESS}}</p>
          <p style="color: #666; margin: 5px 0;">📞 Phone: {{GYM_PHONE}}</p>
          <p style="color: #666; margin: 5px 0;">📧 Email: {{GYM_EMAIL}}</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Export all functions in a single object
module.exports = {
  escapeHtml,
  sendEmail,
  createRegistrationEmail,
  createPaymentConfirmationEmail,
  createStoreBalanceEmail,
  createContactAdminEmail,
  createContactUserEmail,
  createStorePurchaseSuccessEmail,
  createPasswordResetEmail,
  createPasswordResetOTPEmail
};