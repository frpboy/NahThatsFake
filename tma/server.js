
const express = require('express');
const cors = require('cors');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const Razorpay = require('razorpay');
const crypto = require('crypto');
require('dotenv').config();

function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');

// Fail fast with a clear message when required configuration is missing.
// Only variable names are reported, never their values.
const requiredEnvVars = ['SUPABASE_URL', 'SUPABASE_ANON_KEY'];
const missingEnvVars = requiredEnvVars.filter((name) => !process.env[name]);
if (missingEnvVars.length > 0) {
  throw new Error(
    `Missing required environment variables: ${missingEnvVars.join(', ')}. ` +
    'Copy .env.example to .env and fill in every required value.'
  );
}

// Security headers. frame-ancestors still allows embedding inside
// Telegram (web.telegram.org / telegram.org) while blocking other sites.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader(
    'Content-Security-Policy',
    "frame-ancestors 'self' https://web.telegram.org https://telegram.org"
  );
  next();
});

// Lightweight in-memory rate limiting for API routes. Limits can be tuned
// with RATE_LIMIT_WINDOW_MS / RATE_LIMIT_MAX_REQUESTS (see .env.example).
const rateLimitWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000;
const rateLimitMaxRequests = Number(process.env.RATE_LIMIT_MAX_REQUESTS) || 100;
const rateLimitHits = new Map();
app.use('/api', (req, res, next) => {
  const now = Date.now();
  const key = req.ip || 'unknown';
  const entry = rateLimitHits.get(key);
  if (!entry || now - entry.windowStart >= rateLimitWindowMs) {
    rateLimitHits.set(key, { windowStart: now, count: 1 });
    return next();
  }
  entry.count += 1;
  if (entry.count > rateLimitMaxRequests) {
    return res.status(429).json({ error: 'Too many requests, please try again later' });
  }
  return next();
});
// Periodically drop expired rate-limit windows so the map cannot grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitHits) {
    if (now - entry.windowStart >= rateLimitWindowMs) rateLimitHits.delete(key);
  }
}, rateLimitWindowMs).unref();

// Middleware
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://nahthatsfake.vercel.app').split(',');
app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true); // Allow requests with no origin
    if (allowedOrigins.includes(origin)) return callback(null, true);
    if (process.env.NODE_ENV !== 'production' && origin.startsWith('http://localhost')) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  allowedHeaders: ['Content-Type', 'X-Telegram-Init-Data']
}));
app.use(express.json({
  limit: '100kb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.static(path.join(__dirname, 'public')));

// Supabase client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

let paymentSupabase;
function getPaymentSupabase() {
  if (!paymentSupabase) {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for payment fulfillment');
    }
    paymentSupabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  }
  return paymentSupabase;
}

// Server-side read client. The live Supabase project's anon role has no
// SELECT privilege on public.users / public.checks (Postgres 42501), so
// authenticated read endpoints must use the service-role client instead.
// Every caller is behind validateTelegramData, and this client is only
// ever constructed server-side — the service-role key never reaches the
// browser. Shares the cached instance with getPaymentSupabase().
function getServiceRoleSupabase() {
  return getPaymentSupabase();
}

// Razorpay client, created lazily. New purchases are disabled, so the
// server must start and serve the free app without Razorpay credentials;
// only the legacy verification/webhook reconciliation routes need it.
let razorpayClient;
function getRazorpay() {
  if (!razorpayClient) {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      throw new Error('Razorpay is not configured');
    }
    razorpayClient = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET
    });
  }
  return razorpayClient;
}

// Telegram Init Data Validation Middleware
let cachedSecretKey = null;

const validateTelegramData = (req, res, next) => {
  const initData = req.header('X-Telegram-Init-Data');
  
  // Allow skipping validation in dev if explicitly configured (optional)
  if (!initData && process.env.NODE_ENV === 'development') {
    console.warn('Skipping Telegram validation in development (missing header)');
    return next(); 
  }

  if (!initData) {
    return res.status(401).json({ error: 'Missing X-Telegram-Init-Data header' });
  }

  const urlParams = new URLSearchParams(initData);
  const hash = urlParams.get('hash');
  const authDateStr = urlParams.get('auth_date');
  
  if (!hash) {
    return res.status(401).json({ error: 'Missing hash in init data' });
  }

  // 🛡️ Sentinel: Enforce auth_date expiration to prevent replay attacks
  if (!authDateStr) {
    return res.status(401).json({ error: 'Missing auth_date in init data' });
  }

  // Reject malformed, expired, and materially future-dated init data.
  // Allow up to 60 seconds of clock skew for small server/client time differences.
  if (!/^\d+$/.test(authDateStr)) {
    return res.status(401).json({ error: 'Invalid auth_date in init data' });
  }
  const authDate = Number(authDateStr);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authDate) || authDate <= 0 || authDate > now + 60) {
    return res.status(401).json({ error: 'Invalid auth_date in init data' });
  }
  // 24 hours in seconds
  if (now - authDate > 86400) {
    return res.status(401).json({ error: 'Telegram init data expired' });
  }

  urlParams.delete('hash');
  
  const params = [];
  for (const [key, value] of urlParams.entries()) {
    params.push(`${key}=${value}`);
  }
  
  const dataCheckString = params.sort().join('\n');
  
  // 🛡️ Sentinel: Fail securely if BOT_TOKEN is missing instead of using a fallback string
  if (!process.env.BOT_TOKEN) {
    console.error('CRITICAL: BOT_TOKEN is not configured for Telegram validation');
    return res.status(500).json({ error: 'Internal server error: Authentication misconfigured' });
  }

  // ⚡ Bolt: Cache the expensive HMAC computation of the static BOT_TOKEN
  // to avoid redundant cryptographic operations on every single API request.
  if (!cachedSecretKey) {
    cachedSecretKey = crypto
      .createHmac('sha256', 'WebAppData')
      .update(process.env.BOT_TOKEN)
      .digest();
  }

  const calculatedHash = crypto
    .createHmac('sha256', cachedSecretKey)
    .update(dataCheckString)
    .digest('hex');
    
  if (timingSafeCompare(calculatedHash, hash)) {
    // Valid data
    // Parse user data to attach to req
    const userStr = urlParams.get('user');
    if (!userStr) {
      return res.status(401).json({ error: 'Missing user in init data' });
    }
    try {
      const parsedUser = JSON.parse(userStr);
      if (!parsedUser || typeof parsedUser !== 'object' ||
          !Number.isSafeInteger(parsedUser.id) || parsedUser.id <= 0) {
        return res.status(401).json({ error: 'Invalid user in init data' });
      }
      req.telegramUser = parsedUser;
    } catch {
      return res.status(401).json({ error: 'Invalid user in init data' });
    }
    return next();
  } else {
    return res.status(403).json({ error: 'Invalid Telegram data hash' });
  }
};

// Serve the main app
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// API Routes
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

// 🛡️ Shared admin authorization for the /api/admin/* endpoints: the
// owner (OWNER_TELEGRAM_ID env) is always allowed; anyone else must
// have a users row with role 'admin' or 'owner'. Returns true when the
// request is authorized; otherwise the response has already been sent
// (401 no Telegram user, 500 role lookup failed, 403 not an admin).
async function requireAdmin(req, res, failureMessage) {
  const userId = req.telegramUser ? req.telegramUser.id : null;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }

  if (userId.toString() === process.env.OWNER_TELEGRAM_ID) return true;

  const { data: user, error: roleError } = await getServiceRoleSupabase()
    .from('users')
    .select('role')
    .eq('telegram_user_id', userId.toString())
    .single();

  if (roleError && roleError.code !== 'PGRST116') {
    console.error('Admin role lookup error:', roleError);
    res.status(500).json({ error: failureMessage });
    return false;
  }

  if (!user || (user.role !== 'admin' && user.role !== 'owner')) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return false;
  }

  return true;
}

// Admin Stats Endpoint (Protected)
app.get('/api/admin/stats', validateTelegramData, async (req, res) => {
  try {
    if (!await requireAdmin(req, res, 'Failed to fetch stats')) return;

    // ⚡ Bolt: Fetch DB-level counts concurrently instead of pulling all rows into memory
    // and use database-level RPC to calculate total revenue to avoid memory bloat.
    // Each sub-query settles independently: one failing part (e.g. a missing
    // get_total_revenue RPC) must not blank the whole dashboard. Failed
    // parts are logged by name server-side and returned as null + an
    // `errors` entry, so the frontend dashes only the failed tile.
    const statsDb = getServiceRoleSupabase();
    // Each sub-query is also time-bounded: allSettled alone would still
    // wait forever on a hung connection, stalling the healthy results.
    const statsSignal = () => AbortSignal.timeout(10000);
    const [usersResult, bannedResult, checksResult, revenueResult] = await Promise.allSettled([
      statsDb.from('users').select('*', { count: 'exact', head: true }).abortSignal(statsSignal()),
      statsDb.from('users').select('*', { count: 'exact', head: true }).eq('is_banned', true).abortSignal(statsSignal()),
      statsDb.from('checks').select('*', { count: 'exact', head: true }).abortSignal(statsSignal()),
      statsDb.rpc('get_total_revenue').abortSignal(statsSignal())
    ]);

    const errors = [];
    const settleCount = (result, part) => {
      const failure = result.status === 'rejected'
        ? result.reason
        : (result.value && result.value.error) || null;
      if (failure) {
        console.error(`Stats sub-query failed (${part}):`, failure);
        errors.push(part);
        return null;
      }
      return result.value.count || 0;
    };
    const settleRevenue = (result) => {
      const failure = result.status === 'rejected'
        ? result.reason
        : (result.value && result.value.error) || null;
      if (failure) {
        console.error('Stats sub-query failed (revenue):', failure);
        errors.push('revenue');
        return null;
      }
      return {
        inr: result.value.data?.inr || 0,
        stars: result.value.data?.stars || 0
      };
    };

    res.json({
      users: settleCount(usersResult, 'users'),
      banned: settleCount(bannedResult, 'banned'),
      checks: settleCount(checksResult, 'checks'),
      revenue: settleRevenue(revenueResult),
      errors
    });
  } catch (error) {
    console.error('Stats error:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// Admin Users Endpoint (Protected)
app.get('/api/admin/users', validateTelegramData, async (req, res) => {
  try {
    if (!await requireAdmin(req, res, 'Failed to fetch users')) return;

    const { data: users, error } = await getServiceRoleSupabase()
      .from('users')
      .select('telegram_user_id, username, first_name, role, plan, consent_given, is_banned, created_at, last_active_at')
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) {
      console.error('Admin users database error:', error);
      return res.status(500).json({ error: 'Failed to fetch users' });
    }

    res.json({ users: users || [] });
  } catch (error) {
    console.error('Admin users error:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Admin Feedback Endpoint (Protected)
app.get('/api/admin/feedback', validateTelegramData, async (req, res) => {
  try {
    if (!await requireAdmin(req, res, 'Failed to fetch feedback')) return;

    const { data: feedback, error } = await getServiceRoleSupabase()
      .from('feedback')
      .select('id, telegram_user_id, username, first_name, type, message, status, created_at')
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) {
      console.error('Admin feedback database error:', error);
      return res.status(500).json({ error: 'Failed to fetch feedback' });
    }

    res.json({ feedback: feedback || [] });
  } catch (error) {
    console.error('Admin feedback error:', error);
    res.status(500).json({ error: 'Failed to fetch feedback' });
  }
});

// User Profile Endpoint
app.get('/api/user/profile', validateTelegramData, async (req, res) => {
  // Prefer validated user ID from middleware, fallback to query for dev/legacy
  const userId = req.telegramUser ? req.telegramUser.id : null;
  
  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  try {
    // ⚡ Bolt: Fetch user profile and check count concurrently in a single query
    // using resource embedding to reduce database round-trip latency.
    const { data: user, error } = await getServiceRoleSupabase()
      .from('users')
      .select('*, checks(count)')
      .eq('telegram_user_id', userId.toString()) // Ensure string comparison
      .single();

    if (error) {
      // PGRST116 = no row matched: a genuinely missing user.
      // Anything else is a database error and must not be masked as a 404.
      if (error.code === 'PGRST116') {
        return res.status(404).json({ error: 'User not found' });
      }
      console.error('Profile database error:', error);
      return res.status(500).json({ error: 'Failed to fetch profile' });
    }

    if (!user) return res.status(404).json({ error: 'User not found' });

    const checkCount = user.checks && user.checks.length > 0 ? user.checks[0].count : 0;
    delete user.checks; // Maintain flat API response shape

    res.json({ ...user, total_checks: checkCount });
  } catch (error) {
    console.error('Profile error:', error);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// User Role Endpoint
app.get('/api/user/role', validateTelegramData, async (req, res) => {
    const userId = req.telegramUser ? req.telegramUser.id : null;
    if (!userId) return res.status(400).json({ error: 'Missing userId' });
  
    try {
        // Check env override first
        if (userId.toString() === process.env.OWNER_TELEGRAM_ID) {
             return res.json({ role: 'owner' });
        }

      const { data: user, error } = await getServiceRoleSupabase()
        .from('users')
        .select('role')
        .eq('telegram_user_id', userId.toString())
        .single();

      if (error && error.code !== 'PGRST116') {
        console.error('Role database error:', error);
        return res.status(500).json({ error: 'Failed to fetch role' });
      }

      res.json({ role: user?.role || 'user' });
    } catch (error) {
      console.error('Role error:', error);
      res.status(500).json({ error: 'Failed to fetch role' });
    }
});

// User Checks Endpoint
app.get('/api/user/checks', validateTelegramData, async (req, res) => {
    const userId = req.telegramUser ? req.telegramUser.id : null;
    if (!userId) return res.status(400).json({ error: 'Missing userId' });
  
    try {
      // ⚡ Bolt: Fetch user and their recent checks in a single query
      // using parent-to-child resource embedding instead of sequential queries.
      // This saves a database round-trip while maintaining 404 behavior.
      const { data: user, error } = await getServiceRoleSupabase()
        .from('users')
        .select('id, checks(*)')
        .eq('telegram_user_id', userId.toString())
        .order('created_at', { ascending: false, referencedTable: 'checks' })
        .limit(10, { referencedTable: 'checks' })
        .single();

      if (error && error.code !== 'PGRST116') {
        throw error;
      }

      if (!user) return res.status(404).json({ error: 'User not found' });

      res.json({ checks: user.checks || [] });
    } catch (error) {
      console.error('Checks error:', error);
      res.status(500).json({ error: 'Failed to fetch checks' });
    }
  });

// -----------------------------------------------------------------------------
// PAYMENT ENDPOINTS
// -----------------------------------------------------------------------------

// Plan Details Helper
function getPlanDetails(planId) {
  const plans = {
    'ind_weekly': { amount: 2900, days: 7, is_credit: false },
    'ind_monthly': { amount: 9900, days: 30, is_credit: false },
    'ind_annual': { amount: 79900, days: 365, is_credit: false },
    'ind_lifetime': { amount: 199900, days: 36500, is_credit: false },
    'credits_50': { amount: 4900, credits: 50, is_credit: true },
    'credits_100': { amount: 8900, credits: 100, is_credit: true },
    'grp_monthly': { amount: 29900, days: 30, is_credit: false },
    'grp_annual': { amount: 299900, days: 365, is_credit: false }
  };
  return plans[planId];
}

// 1. Create Razorpay Order
// New purchases were disabled on 2026-11-16. Keep verification and webhook
// routes below so payments already in flight can still be reconciled.
app.post('/api/payment/create-razorpay-order', validateTelegramData, async (req, res) => {
  return res.status(410).json({ error: 'Payments are no longer accepted' });
});

// 2. Verify Razorpay Payment
app.post('/api/payment/verify-razorpay', validateTelegramData, async (req, res) => {
  const { planId, razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;
  const userId = req.telegramUser ? req.telegramUser.id : null;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  if (!process.env.RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ error: 'Razorpay secret not configured' });
  }

  const generated_signature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update((razorpay_order_id || '') + "|" + (razorpay_payment_id || ''))
    .digest('hex');

  if (timingSafeCompare(generated_signature, razorpay_signature)) {
    // Payment verified
    try {
      // 🛡️ Sentinel: Fetch authentic order details from Razorpay to prevent parameter spoofing
      const razorpayOrder = await getRazorpay().orders.fetch(razorpay_order_id);
      if (!razorpayOrder || !razorpayOrder.notes) {
        throw new Error('Invalid order metadata from Razorpay');
      }

      const authenticPlanId = razorpayOrder.notes.planId;
      const authenticUserId = razorpayOrder.notes.telegramUserId;

      if (authenticPlanId !== planId || authenticUserId?.toString() !== userId.toString()) {
        console.error('Parameter spoofing detected:', {
           clientPlan: planId, authenticPlan: authenticPlanId,
           clientUser: userId, authenticUser: authenticUserId
        });
        throw new Error('Payment metadata mismatch');
      }

      const planDetails = getPlanDetails(planId);
      if (!planDetails) throw new Error('Invalid plan');
      if (razorpayOrder.currency !== 'INR' || razorpayOrder.amount !== planDetails.amount) {
        throw new Error('Payment amount mismatch');
      }

      const paymentClient = getPaymentSupabase();
      const { data: user } = await paymentClient
        .from('users')
        .select('id')
        .eq('telegram_user_id', userId.toString())
        .single();
      if (!user) throw new Error('User not found');

      const premiumUntil = planDetails.is_credit
        ? null
        : new Date(Date.now() + planDetails.days * 24 * 60 * 60 * 1000).toISOString();
      const { error: fulfillmentError } = await paymentClient.rpc('fulfill_payment', {
        p_user_id: user.id,
        p_plan_id: planId,
        p_payment_id: razorpay_payment_id,
        p_payment_method: 'razorpay',
        p_amount_inr: planDetails.amount,
        p_order_id: razorpay_order_id,
        p_premium_until: premiumUntil,
        p_credits: planDetails.is_credit ? planDetails.credits : 0
      });
      if (fulfillmentError) {
        throw new Error('Failed to fulfill payment');
      }

      res.json({ success: true });
    } catch (error) {
      console.error('DB Update Error:', error);
      res.status(500).json({ error: 'Database update failed' });
    }
  } else {
    res.status(400).json({ success: false, error: 'Signature verification failed' });
  }
});

// 3. Create Stars Invoice
// New purchases were disabled on 2026-11-16. The successful-payment handler
// remains available to reconcile invoices that were already issued.
app.post('/api/payment/create-stars-invoice', validateTelegramData, async (req, res) => {
  return res.status(410).json({ error: 'Payments are no longer accepted' });
});

// 4. Razorpay Webhook (Server-to-Server)
app.post('/api/payment/razorpay-webhook', async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
  
  // Validate signature
  const signature = req.headers['x-razorpay-signature'];
  if (!signature) return res.status(400).send('Missing signature');
  if (!secret) return res.status(500).send('Webhook secret not configured');
  
  const shasum = crypto.createHmac('sha256', secret);
  shasum.update(req.rawBody || '');
  const digest = shasum.digest('hex');

  // If testing, log both for debugging (remove in production)
  // console.log('Webhook Debug:', { digest, signature, secret: !!secret });

  if (timingSafeCompare(digest, signature)) {
    // Verified
    const event = req.body.event;
    const payload = req.body.payload;

    console.log(`Received Razorpay webhook: ${event}`);

    try {
      if (event === 'order.paid' || event === 'payment.captured') {
        const payment = payload.payment.entity;
        const order = payload.order.entity;
        
        // Extract metadata from notes
        const { telegramUserId, planId } = payment.notes || order.notes || {};
        
        if (telegramUserId && planId) {
          const planDetails = getPlanDetails(planId);
          if (!planDetails || payment.currency !== 'INR' || order.currency !== 'INR'
              || payment.amount !== planDetails.amount || order.amount !== planDetails.amount) {
            throw new Error('Webhook payment metadata mismatch');
          }

          const paymentClient = getPaymentSupabase();
          const { data: user } = await paymentClient
            .from('users')
            .select('id')
            .eq('telegram_user_id', telegramUserId.toString())
            .single();

          if (user) {
            const premiumUntil = planDetails.is_credit
              ? null
              : new Date(Date.now() + planDetails.days * 24 * 60 * 60 * 1000).toISOString();
            const { error: fulfillmentError } = await paymentClient.rpc('fulfill_payment', {
              p_user_id: user.id,
              p_plan_id: planId,
              p_payment_id: payment.id,
              p_payment_method: 'razorpay',
              p_amount_inr: payment.amount,
              p_order_id: order.id,
              p_premium_until: premiumUntil,
              p_credits: planDetails.is_credit ? planDetails.credits : 0
            });
            if (fulfillmentError) {
              throw new Error('Failed to fulfill webhook payment');
            }
            console.log(`Webhook: Fulfilled ${planId} for user ${telegramUserId}`);
          }
        }
      }
    } catch (err) {
      console.error('Webhook processing error:', err);
      // Return 200 anyway to prevent Razorpay from retrying indefinitely on logic errors
    }
    
    res.json({ status: 'ok' });
  } else {
    res.status(400).send('Invalid signature');
  }
});

// API 404 handler: unknown API routes get JSON, not the SPA or an HTML error.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Global error handler. Details are logged server-side only; clients get a
// generic message so stack traces and internals are never leaked.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large' });
  }
  console.error('Unhandled error:', err);
  return res.status(500).json({ error: 'Internal server error' });
});

// Start the server only when run directly (node server.js). When the app is
// imported, e.g. by Vercel (tma/api/index.js) or by tests, it must not listen.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;
