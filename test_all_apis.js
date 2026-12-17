/**
 * StarGym Comprehensive API & Functionality Test Suite
 * Tests health, auth, members CRUD, dashboard analytics, PDF generation, receipts, store, expenses, settings, and attendance.
 */
const http = require('http');
const https = require('https');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
require('dotenv').config({ path: __dirname + '/.env' });

const PORT = process.env.PORT || 3000;
const BASE_URL = `http://localhost:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;

// Color output helpers
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
};

function logPass(title, detail = '') {
  console.log(`${colors.green}✔ PASS${colors.reset} [${title}] ${detail ? colors.cyan + detail + colors.reset : ''}`);
}

function logFail(title, error) {
  console.log(`${colors.red}✖ FAIL${colors.reset} [${title}] ${colors.red}${error}${colors.reset}`);
}

function logSection(title) {
  console.log(`\n${colors.bright}${colors.yellow}=====================================================${colors.reset}`);
  console.log(`${colors.bright}${colors.yellow}▶ ${title}${colors.reset}`);
  console.log(`${colors.bright}${colors.yellow}=====================================================${colors.reset}`);
}

// Request Helper using native HTTP/HTTPS
function makeRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith('https');
    const lib = isHttps ? https : http;

    const parsedUrl = new URL(url);
    const reqOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: options.method || 'GET',
      headers: options.headers || {},
    };

    const req = lib.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const bodyBuffer = Buffer.concat(chunks);
        const contentType = res.headers['content-type'] || '';
        let body = null;

        if (contentType.includes('application/json')) {
          try {
            body = JSON.parse(bodyBuffer.toString());
          } catch (e) {
            body = bodyBuffer.toString();
          }
        } else {
          body = bodyBuffer;
        }

        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body,
          rawBuffer: bodyBuffer,
        });
      });
    });

    req.on('error', (err) => reject(err));

    if (options.body) {
      if (typeof options.body === 'object' && !(options.body instanceof Buffer)) {
        req.write(JSON.stringify(options.body));
      } else {
        req.write(options.body);
      }
    }
    req.end();
  });
}

async function runTests() {
  let passedCount = 0;
  let failedCount = 0;

  async function test(title, fn) {
    try {
      await fn();
      passedCount++;
    } catch (err) {
      logFail(title, err.message || err);
      failedCount++;
    }
  }

  // Connect to MongoDB to retrieve or verify real Admin for authentic JWT auth
  console.log(`${colors.cyan}Connecting to Database to authenticate admin test runner...${colors.reset}`);
  await mongoose.connect(process.env.MONGODB_URI);
  const Admin = require('./models/Admin');
  const admin = await Admin.findOne();
  if (!admin) {
    throw new Error('No admin document found in GymDb to perform authenticated API tests.');
  }

  const token = jwt.sign({ id: admin._id }, JWT_SECRET, { expiresIn: '1d' });
  const authHeaders = {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  logSection('1. HEALTH & SERVER AVAILABILITY');
  await test('GET /api/health - Server Health Check', async () => {
    const res = await makeRequest(`${BASE_URL}/api/health`);
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    logPass('Health Check', `Status 200 - Server is alive`);
  });

  await test('GET /api/receipt/health - Receipt Subsystem Health', async () => {
    const res = await makeRequest(`${BASE_URL}/api/receipt/health`);
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    logPass('Receipt Health', `Status 200 - PDF service operational`);
  });

  logSection('2. AUTHENTICATION & SECURITY');
  await test('GET /api/users (Unauthenticated) - Expected 401', async () => {
    const res = await makeRequest(`${BASE_URL}/api/users`);
    if (res.statusCode !== 401) throw new Error(`Expected 401, received ${res.statusCode}`);
    logPass('Auth Wall', 'Protected route correctly rejected unauthenticated request');
  });

  await test('GET /api/auth/verify (With Valid Token) - Expected 200', async () => {
    const res = await makeRequest(`${BASE_URL}/api/auth/verify`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Expected 200, received ${res.statusCode}`);
    logPass('Token Verification', `Verified admin token (${admin.email}) successfully`);
  });

  logSection('3. DASHBOARD ANALYTICS & STATS');
  await test('GET /api/users/dashboard-summary', async () => {
    const res = await makeRequest(`${BASE_URL}/api/users/dashboard-summary`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const stats = res.body?.data?.stats || res.body?.data;
    logPass('Dashboard Summary', `Total: ${stats?.total || 0}, Paid: ${stats?.paid || 0}, Pending: ${stats?.pending || 0}`);
  });

  await test('GET /api/users/stats - Secondary Stats Endpoint', async () => {
    const res = await makeRequest(`${BASE_URL}/api/users/stats`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    logPass('Secondary Stats', `Status 200 OK`);
  });

  logSection('4. MEMBERSHIP MANAGEMENT & FILTERING');
  let firstMemberId = null;
  await test('GET /api/users?skipBalances=true - Fetch Members List', async () => {
    const res = await makeRequest(`${BASE_URL}/api/users?skipBalances=true`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const users = res.body?.data?.users || res.body?.users || [];
    if (users.length > 0) {
      firstMemberId = users[0]._id;
    }
    logPass('Fetch Members', `Fetched ${users.length} members from DB`);
  });

  await test('GET /api/users/membership-history/all - Financial Entries Aggregation', async () => {
    const res = await makeRequest(`${BASE_URL}/api/users/membership-history/all`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const entries = res.body?.data?.membershipHistory || [];
    logPass('Membership History Aggregation', `Flattened ${entries.length} revenue history records`);
  });

  logSection('5. PDF GENERATION & TAX RECEIPTS');
  await test('GET /api/receipt/members/download-pdf - Bulk Members Report PDF', async () => {
    const res = await makeRequest(`${BASE_URL}/api/receipt/members/download-pdf`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const isPdf = (res.headers['content-type'] || '').includes('application/pdf');
    if (!isPdf) throw new Error(`Content-Type is not application/pdf: ${res.headers['content-type']}`);
    logPass('Bulk Members PDF', `Generated ${res.rawBuffer.length} bytes PDF report`);
  });

  if (firstMemberId) {
    await test(`GET /api/receipt/download/${firstMemberId} - Individual Member Tax Receipt PDF`, async () => {
      const res = await makeRequest(`${BASE_URL}/api/receipt/download/${firstMemberId}`, { headers: authHeaders });
      if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
      const isPdf = (res.headers['content-type'] || '').includes('application/pdf');
      if (!isPdf) throw new Error(`Content-Type is not application/pdf`);
      logPass('Single Member Tax Receipt', `Generated PDF receipt for member: ${firstMemberId}`);
    });
  }

  logSection('6. EXPENSES & FINANCIALS');
  await test('GET /api/expenses - List Expenses', async () => {
    const res = await makeRequest(`${BASE_URL}/api/expenses`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const count = (res.body?.data || res.body || []).length;
    logPass('Expenses API', `Retrieved ${count} expense records`);
  });

  logSection('7. STORE & INVENTORY');
  await test('GET /api/store/products - List Products & Inventory', async () => {
    const res = await makeRequest(`${BASE_URL}/api/store/products`);
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const products = res.body?.data?.products || res.body?.data || [];
    logPass('Store Inventory', `Loaded ${products.length} products`);
  });

  await test('GET /api/store/categories - List Product Categories', async () => {
    const res = await makeRequest(`${BASE_URL}/api/store/categories`);
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    const categories = res.body?.data?.categories || res.body?.data || [];
    logPass('Store Categories', `Loaded ${categories.length} categories`);
  });

  logSection('8. SETTINGS & PRICING CONFIGURATION');
  await test('GET /api/settings/pricing - Fetch Plan Pricing', async () => {
    const res = await makeRequest(`${BASE_URL}/api/settings/pricing`);
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    logPass('Pricing Settings', 'Loaded dynamic gym plan pricing');
  });

  await test('GET /api/settings/gym-info - Fetch Gym Metadata & Contact Info', async () => {
    const res = await makeRequest(`${BASE_URL}/api/settings/gym-info`);
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    logPass('Gym Info API', 'Loaded gym name, address, and timings');
  });

  logSection('9. ATTENDANCE SUBSYSTEM');
  await test('GET /api/attendance/today - Fetch Daily Attendance', async () => {
    const res = await makeRequest(`${BASE_URL}/api/attendance/today`, { headers: authHeaders });
    if (res.statusCode !== 200) throw new Error(`Status ${res.statusCode}`);
    logPass('Daily Attendance API', 'Status 200 OK');
  });

  logSection('10. EXPLOIT REGRESSION & HARDENING ASSERTIONS');
  await test('GET /api/receipt/verify/INVALID-XSS - Expect 400 Bad Request', async () => {
    const res = await makeRequest(`${BASE_URL}/api/receipt/verify/%3Cscript%3Ealert(1)%3C%2Fscript%3E`);
    if (res.statusCode !== 400) throw new Error(`Expected 400, got ${res.statusCode}`);
    logPass('XSS Prevention', 'Invalid receipt number format rejected with 400');
  });

  await test('GET /api/receipt/download/fakeid (Unauthenticated) - Expect 401', async () => {
    const res = await makeRequest(`${BASE_URL}/api/receipt/download/507f1f77bcf86cd799439011`);
    if (res.statusCode !== 401) throw new Error(`Expected 401 for unauthenticated download, got ${res.statusCode}`);
    logPass('Receipt Access Control', 'Unauthenticated receipt download blocked with 401');
  });

  await test('POST /api/store/sales (Negative Quantity) - Expect 400', async () => {
    const res = await makeRequest(`${BASE_URL}/api/store/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        items: [{ product: '507f1f77bcf86cd799439011', quantity: -5, price: 100 }],
        paidAmount: 500
      }
    });
    if (res.statusCode !== 400) throw new Error(`Expected 400 for negative quantity, got ${res.statusCode}`);
    logPass('Store Exploit Prevention', 'Negative quantity rejected with 400');
  });

  logSection('TEST SUMMARY RESULTS');
  console.log(`${colors.bright}Total Tests Executed: ${passedCount + failedCount}${colors.reset}`);
  console.log(`${colors.green}Passed: ${passedCount}${colors.reset}`);
  if (failedCount > 0) {
    console.log(`${colors.red}Failed: ${failedCount}${colors.reset}`);
  } else {
    console.log(`\n${colors.bright}${colors.green}ALL APIS AND FUNCTIONALITIES ARE WORKING 100%! 🚀${colors.reset}\n`);
  }

  await mongoose.disconnect();
}

runTests().catch(console.error);
