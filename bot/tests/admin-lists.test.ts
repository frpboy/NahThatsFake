import assert from 'node:assert/strict';

// Source-level assertions for the admin user/feedback lists and the
// feedback button-tap fix, following the repo's existing source-test
// precedent (tests/command-routing.test.ts). The bot needs a live
// grammY context, Telegram API and Supabase to run in-process, so the
// invariants are pinned structurally here:
//
//   1. /users replies with a list, not just a count: it selects user
//      rows from `users`, ordered by created_at descending, limited.
//   2. /feedbacks exists, is admin-gated like the other admin commands,
//      and lists only feedback with status 'open', latest first,
//      limited.
//   3. The message:text handler checks the menu-button label set
//      (MENU_BUTTON_LABELS) BEFORE inserting into `feedback`, so a
//      reply-keyboard tap while feedback is pending can never be
//      stored as the feedback text (production stored a literal
//      "📝 Feedback" as a new user's complaint).
//
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require('node:fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require('node:path');

function readIndex(): string {
  return fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8');
}

/** Slice out one bot.command handler's source region. */
function commandRegion(source: string, name: string): string {
  const start = source.indexOf(`bot.command('${name}'`);
  assert.notEqual(start, -1, `index.ts: bot.command('${name}') not found`);
  const rest = source.slice(start + 1);
  const next = rest.search(/bot\.command\('/);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
}

function run(): void {
  const source = readIndex();

  // (1) /users selects a page of user rows, newest first.
  const users = commandRegion(source, 'users');
  assert.ok(users.includes(".from('users')"), "index.ts: /users must query the users table");
  assert.ok(
    users.includes(".order('created_at', { ascending: false })"),
    'index.ts: /users must order users by created_at descending'
  );
  assert.ok(users.includes('.limit(20)'), 'index.ts: /users must limit the list to 20 users');
  assert.ok(
    users.includes('await isAdmin('),
    'index.ts: /users must stay admin-gated'
  );

  // (2) /feedbacks exists, is admin-gated, and lists open feedback only.
  const feedbacks = commandRegion(source, 'feedbacks');
  assert.ok(
    feedbacks.includes('await isAdmin('),
    'index.ts: /feedbacks must be admin-gated (isAdmin check in its handler)'
  );
  assert.ok(feedbacks.includes(".from('feedback')"), "index.ts: /feedbacks must query the feedback table");
  assert.ok(
    feedbacks.includes(".eq('status', 'open')"),
    "index.ts: /feedbacks must filter feedback by status 'open'"
  );
  assert.ok(
    feedbacks.includes(".order('created_at', { ascending: false })"),
    'index.ts: /feedbacks must order feedback by created_at descending'
  );
  assert.ok(feedbacks.includes('.limit(10)'), 'index.ts: /feedbacks must limit the list to 10 items');
  assert.ok(
    feedbacks.includes('📬 No open feedback.'),
    'index.ts: /feedbacks must reply "📬 No open feedback." when nothing is open'
  );

  // The admin panel listing advertises both list commands.
  assert.ok(source.includes('/users – User list (latest 20)'), 'index.ts: admin panel must list /users as a list');
  assert.ok(source.includes('/feedbacks – Open feedback'), 'index.ts: admin panel must list /feedbacks');

  // (3) The button-tap guard runs before the feedback insert.
  const textHandler = source.indexOf("bot.on('message:text'");
  assert.notEqual(textHandler, -1, 'index.ts: message:text handler not found');
  const text = source.slice(textHandler);

  for (const label of ['👤 My Account', '⭐ Premium', '🤖 Bot Info', '📝 Feedback', '🛠 Support', '📱 Open App']) {
    assert.ok(
      source.includes(`'${label}'`),
      `index.ts: MENU_BUTTON_LABELS must contain the exact keyboard label '${label}'`
    );
  }
  assert.ok(
    source.includes('const MENU_BUTTON_LABELS = new Set<string>(['),
    'index.ts: MENU_BUTTON_LABELS constant set missing'
  );

  const guard = text.indexOf('MENU_BUTTON_LABELS.has(text)');
  assert.notEqual(guard, -1, 'index.ts: message handler must check MENU_BUTTON_LABELS before feedback insert');
  const insert = text.indexOf(".from('feedback')");
  assert.notEqual(insert, -1, 'index.ts: feedback insert not found in message handler');
  assert.ok(guard < insert, 'index.ts: MENU_BUTTON_LABELS check must precede the feedback insert');

  // The guard cancels the pending feedback (state delete) so the tap
  // falls through to menu handling instead of being stored.
  const guardRegion = text.slice(guard, insert);
  assert.ok(
    guardRegion.includes('feedbackState.delete(userId)'),
    'index.ts: button-tap guard must delete the pending feedbackState'
  );

  console.log('Admin lists assertions passed');
}

run();
