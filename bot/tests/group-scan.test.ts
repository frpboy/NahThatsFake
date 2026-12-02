import assert from 'node:assert/strict';
import {
  GroupScanLimiter,
  GroupScanLimits,
  extractFirstUrl,
  shouldAlert,
  GROUP_JOIN_MESSAGE,
  PROTECT_ON_TEXT,
  protectStatusText
} from '../src/services/groupScan';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require('node:fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require('node:path');

const limits: GroupScanLimits = {
  perUserWindowMs: 10 * 60 * 1000,
  perUserMax: 3,
  perGroupPerHour: 5,
  perGroupPerDay: 8,
  globalPerDay: 12
};
const H = 60 * 60 * 1000;

function run(): void {
  // Per-user limit: 3 per window in one group, then refused; refusal consumes nothing.
  let l = new GroupScanLimiter(limits);
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) assert.equal(l.tryConsume('g1', 'u1', t0 + i).allowed, true);
  assert.deepEqual(l.tryConsume('g1', 'u1', t0 + 10), { allowed: false, reason: 'user' });
  assert.equal(l.tryConsume('g1', 'u2', t0 + 11).allowed, true, 'other user is unaffected');
  assert.equal(l.tryConsume('g1', 'u1', t0 + limits.perUserWindowMs + 100).allowed, true, 'user window resets');

  // Per-group hourly limit, then recovers after an hour.
  l = new GroupScanLimiter(limits);
  for (let i = 0; i < 5; i++) assert.equal(l.tryConsume('g1', `u${i}`, t0 + i).allowed, true);
  assert.deepEqual(l.tryConsume('g1', 'u9', t0 + 100), { allowed: false, reason: 'group_hour' });
  assert.equal(l.tryConsume('g2', 'u9', t0 + 100).allowed, true, 'other group is unaffected');
  assert.equal(l.tryConsume('g1', 'u9', t0 + H + 1000).allowed, true, 'hour window resets');

  // Per-group daily limit.
  l = new GroupScanLimiter(limits);
  let n = 0;
  for (let h = 0; h < 4; h++) {
    for (let i = 0; i < 5; i++) {
      if (l.tryConsume('g1', `u${h}-${i}`, t0 + h * H * 1.1 + i).allowed) n++;
    }
  }
  assert.equal(n, limits.perGroupPerDay, 'group day cap holds');

  // Global daily cap across many groups: a huge number of groups cannot exceed it.
  l = new GroupScanLimiter(limits);
  let allowed = 0;
  let lastReason = '';
  for (let g = 0; g < 50; g++) {
    const r = l.tryConsume(`g${g}`, 'u', t0 + g);
    if (r.allowed) allowed++;
    else lastReason = r.reason;
  }
  assert.equal(allowed, limits.globalPerDay);
  assert.equal(lastReason, 'global_day');
  assert.equal(l.tryConsume('gx', 'u', t0 + 25 * H).allowed, true, 'global cap resets after a day');

  // A refused request must not consume budget.
  l = new GroupScanLimiter({ ...limits, perUserMax: 1 });
  assert.equal(l.tryConsume('g1', 'u1', t0).allowed, true);
  for (let i = 0; i < 20; i++) assert.equal(l.tryConsume('g1', 'u1', t0 + 1 + i).allowed, false);
  for (let i = 0; i < 4; i++) assert.equal(l.tryConsume('g1', `v${i}`, t0 + 100 + i).allowed, true);

  // URL extraction.
  assert.equal(extractFirstUrl('look https://evil.example/x?a=1, now'), 'https://evil.example/x?a=1');
  assert.equal(extractFirstUrl('(see http://a.example/b)'), 'http://a.example/b');
  assert.equal(extractFirstUrl('no link here'), null);
  assert.equal(extractFirstUrl(undefined), null);

  // Only risky results trigger a group reply.
  assert.equal(shouldAlert('HIGH'), true);
  assert.equal(shouldAlert('MEDIUM'), true);
  assert.equal(shouldAlert('LOW'), false);

  // Copy never claims a premium requirement and says it is free.
  for (const t of [GROUP_JOIN_MESSAGE, PROTECT_ON_TEXT, protectStatusText(true), protectStatusText(false)]) {
    assert.doesNotMatch(t, /premium plan|requires an active/i);
  }
  assert.match(GROUP_JOIN_MESSAGE, /free/i);
  assert.match(GROUP_JOIN_MESSAGE, /\/protect on/);

  // Wiring (source-level, same precedent as command-routing.test.ts).
  const index: string = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8');
  assert.doesNotMatch(index, /requires an active premium plan/, 'false premium message is gone');
  assert.match(index, /bot\.command\('protect', handleProtect\)/);
  assert.ok(
    index.indexOf("bot.command('protect'") < index.indexOf("bot.on('message:text'"),
    '/protect is registered before the text handler'
  );
  const textStart = index.indexOf("bot.on('message:text'");
  const firstGroupGuard = index.indexOf('isGroupChat(ctx)', textStart);
  const menuBranch = index.indexOf("text.includes('Support')", textStart);
  assert.ok(firstGroupGuard > -1 && firstGroupGuard < menuBranch, 'group text never reaches menu/feedback branches');
  const photoStart = index.indexOf("bot.on('message:photo'");
  const photoGuard = index.indexOf('processGroupImage', photoStart);
  const photoCredits = index.indexOf('processImageCheck', photoStart);
  assert.ok(photoGuard > -1 && photoGuard < photoCredits, 'group photos use the group scanner, not the credit path');

  const handler: string = fs.readFileSync(path.join(__dirname, '../src/handlers/groupProtect.ts'), 'utf8');
  assert.doesNotMatch(handler, /reserveCredit|settleCredit|checkCredits/, 'group scans never touch user credits');
  // The limiter is consumed before every paid provider call and the paid call comes after it.
  assert.ok(handler.indexOf('tryConsume') < handler.indexOf('detectDeepfake('), 'image: limiter before provider');
  assert.ok(handler.lastIndexOf('tryConsume') < handler.indexOf('checkUrlSafety('), 'link: limiter before provider');
  assert.match(handler, /return false; \/\/ fail closed/, 'lookup error fails closed');
  assert.match(handler, /member\.status === 'administrator' \|\| member\.status === 'creator'/, 'admin-only toggle');

  console.log('group-scan tests passed');
}

run();
