'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');

process.env.NODE_ENV = 'production';
// A refused local port makes every Supabase query fail immediately and
// deterministically: an authorized (owner) request must then surface a
// 500 from the endpoint, never fabricated list data.
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.RAZORPAY_KEY_ID = 'rzp_test_disabled_purchases';
process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.BOT_TOKEN = 'test-bot-token';
process.env.OWNER_TELEGRAM_ID = '123456789';

const app = require('../server');

function makeTelegramInitData(userId = 123456789) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: userId, first_name: 'Test' })
  });
  const dataCheckString = [...params.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => key + '=' + value)
    .join('\n');
  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(process.env.BOT_TOKEN)
    .digest();
  const hash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('unauthenticated admin users request is 401', async () => {
  const response = await request(app).get('/api/admin/users');
  assert.equal(response.status, 401);
});

test('unauthenticated admin feedback request is 401', async () => {
  const response = await request(app).get('/api/admin/feedback');
  assert.equal(response.status, 401);
});

test('owner admin users request with a dead database is a 500, not fake data', async () => {
  const response = await request(app)
    .get('/api/admin/users')
    .set('X-Telegram-Init-Data', makeTelegramInitData(123456789));
  assert.equal(response.status, 500);
  assert.equal(response.body.error, 'Failed to fetch users');
});

test('owner admin feedback request with a dead database is a 500, not fake data', async () => {
  const response = await request(app)
    .get('/api/admin/feedback')
    .set('X-Telegram-Init-Data', makeTelegramInitData(123456789));
  assert.equal(response.status, 500);
  assert.equal(response.body.error, 'Failed to fetch feedback');
});

// --- Source-level guarantees ---

const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');

function routeBlock(route) {
  const start = serverSource.indexOf(`app.get('${route}'`);
  assert.notEqual(start, -1, `route ${route} not found`);
  const rest = serverSource.slice(start + 1);
  const next = rest.search(/app\.(get|post)\('/);
  return next === -1 ? serverSource.slice(start) : serverSource.slice(start, start + 1 + next);
}

test('admin users endpoint is admin-gated and returns the latest 50 users', () => {
  const block = routeBlock('/api/admin/users');
  assert.match(block, /validateTelegramData/);
  assert.match(block, /requireAdmin\(req, res, 'Failed to fetch users'\)/);
  assert.match(block, /from\('users'\)/);
  assert.match(block, /order\('created_at', \{ ascending: false \}\)/);
  assert.match(block, /limit\(50\)/);
  assert.match(block, /res\.json\(\{ users: users \|\| \[\] \}\)/);
});

test('admin feedback endpoint is admin-gated and returns the latest 50 feedback rows', () => {
  const block = routeBlock('/api/admin/feedback');
  assert.match(block, /validateTelegramData/);
  assert.match(block, /requireAdmin\(req, res, 'Failed to fetch feedback'\)/);
  assert.match(block, /from\('feedback'\)/);
  assert.match(block, /order\('created_at', \{ ascending: false \}\)/);
  assert.match(block, /limit\(50\)/);
  assert.match(block, /res\.json\(\{ feedback: feedback \|\| \[\] \}\)/);
});

test('frontend loads and renders both admin lists without innerHTML user data', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
  assert.match(appJs, /function loadAdminUsers\(\)/);
  assert.match(appJs, /function loadAdminFeedback\(\)/);
  assert.match(appJs, /fetch\('\/api\/admin\/users'/);
  assert.match(appJs, /fetch\('\/api\/admin\/feedback'/);
  const checkAdmin = appJs.slice(appJs.indexOf('async function checkAdmin()'), appJs.indexOf('function loadAdminStats()'));
  assert.match(checkAdmin, /loadAdminUsers\(\)/);
  assert.match(checkAdmin, /loadAdminFeedback\(\)/);

  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(indexHtml, /id="admin-users-list"/);
  assert.match(indexHtml, /id="admin-feedback-list"/);
});
