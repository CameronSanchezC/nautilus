// Notification settings tests: customer and admin usage/failure email
// toggles are separate, usage alerts dedupe per threshold and period,
// failure alerts throttle to once an hour per source.
// Run: node --test tests/notifications.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');
const emailLib = require('../lib/email');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';

test('notification templates and UI wiring, no em dashes', () => {
  const ids = emailLib.listEmailTemplates().map((t) => t.id);
  for (const id of ['usageAlert80', 'usageAlert100', 'usageAlertAdmin80',
    'usageAlertAdmin100',
    'failureAlert', 'failureAlertAdmin',
    'signupAlertAdmin', 'subscriptionAlertAdmin']) {
    assert.ok(ids.includes(id), 'catalog: ' + id);
    const preview = emailLib.previewEmailTemplate(id, 'https://app.nautiluscx.com');
    assert.ok(preview.subject && preview.text && preview.html, id);
    assert.ok(!preview.text.includes('—'), id + ': no em dash');
  }
  const usage = emailLib.usageAlertEmail({
    name: 'Cam', used: 16, limit: 20, threshold: 80, planName: 'Free',
    appUrl: 'https://app.nautiluscx.com',
  });
  assert.match(usage.subject, /80%/);
  assert.match(usage.text, /16 of your 20 scans/);
  const failure = emailLib.failureAlertEmail({
    name: 'Cam', audience: 'admin', customerEmail: 'jamie@example.com',
    source: 'gorgias', code: 'analyzer_error',
    appUrl: 'https://app.nautiluscx.com',
  });
  assert.match(failure.subject, /gorgias scan failed/);
  assert.match(failure.text, /jamie@example\.com/);

  const dash = read('public/dashboard.html');
  for (const line of [
    'id="notifications-card"',
    'id="notify-usage"',
    'id="notify-failure"',
    'Email at 80% and 100% of your monthly scan limit.',
    'At most once an hour per source.',
    'fetch("/api/account/notifications"',
    'function applyNotifications(u)',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  assert.ok(!dash.includes('—'), 'dashboard: no em dash');

  const admin = read('public/admin.html');
  for (const line of [
    'data-nav="notifications"',
    'data-section="notifications"',
    'id="admin-notify-usage"',
    'id="admin-notify-failure"',
    'id="admin-notify-signup"',
    'id="admin-notify-subscription"',
    'New signup alerts',
    'Subscription alerts',
    'Customer usage alerts',
    '<h1>Notifications</h1>',
    'fetch("/api/admin/notifications"',
    '"notifications"]',
  ]) assert.ok(admin.includes(line), 'admin: ' + line);
  assert.ok(!admin.includes('—'), 'admin: no em dash');

  const server = read('server.js');
  assert.ok(server.includes("'/api/account/notifications'"));
  assert.ok(server.includes("'/api/admin/notifications'"));
  assert.ok(server.includes('queueSignupNotification(user'));
  assert.ok(server.includes('queueSubscriptionNotification(user, kind'));
  assert.ok(!server.includes('—'), 'server: no em dash');
  assert.ok(!read('lib/store.js').includes('—'), 'store: no em dash');
  assert.ok(!read('lib/email.js').includes('—'), 'email: no em dash');
  assert.ok(!read('README.md').includes('—'), 'readme: no em dash');
});

test('toggles, usage dedupe, failure throttle, opt-outs', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-notify-'));
  const passwordHash = await auth.hashPassword('password123');
  const now = new Date().toISOString();
  const mkUser = (id, email, name, extra = {}) => ({
    id, email, password_hash: passwordHash, name, company: 'Example Co',
    plan: 'free', checks_limit: 20, is_suspended: false,
    email_verified_at: now, created_at: now, ...extra,
  });
  // Customer at the limit (100%), one under it for failure alerts,
  // and one with both customer toggles off.
  const checks = [];
  for (let i = 0; i < 20; i++) {
    checks.push({
      id: 'check-' + i, user_id: 'cust-full', email: 'full@example.com',
      verdict: 'likely_real', risk: 5, claim_context: '',
      result_json: null, source: 'dashboard', ticket_id: '',
      created_at: now,
    });
  }
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    unlocks: [], waitlist: [], sessions: [], checks,
    checkFeedback: [], userCheckFeedback: [], apiKeys: [],
    gorgiasConnections: [], emailLogs: [], totpChallenges: [],
    demoCapHits: [], settings: {},
    users: [
      mkUser('admin-1', 'admin@example.com', 'Admin'),
      mkUser('cust-full', 'full@example.com', 'Full Customer'),
      mkUser('cust-fail', 'fail@example.com', 'Fail Customer'),
      mkUser('cust-off', 'off@example.com', 'Off Customer', {
        notify_usage_email: false, notify_failure_email: false,
      }),
    ],
  }));

  const appPort = 29000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      OPENAI_API_KEY: '',
      ADMIN_EMAILS: 'admin@example.com',
      EMAIL_PROVIDER: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  const login = async (email) => {
    const r = await call('POST', '/api/auth/login', {
      body: { email, password: 'password123' },
    });
    assert.strictEqual(r.status, 200, email);
    if (r.data.twoFactorRequired) return completeLogin(call, r, email);
    if (r.data.twoFactorSetupRequired) {
      await enableAuthenticator(call, r.cookie, email);
    }
    return r;
  };
  const admin = await login('admin@example.com');
  const full = await login('full@example.com');
  const fail = await login('fail@example.com');
  const off = await login('off@example.com');

  // Defaults on; admin sees both sets, customers only their own.
  assert.deepStrictEqual(full.data.user.notifications,
    { usageEmail: true, failureEmail: true });
  assert.strictEqual(full.data.user.adminNotifications, undefined);
  assert.deepStrictEqual(admin.data.user.notifications,
    { usageEmail: true, failureEmail: true });
  assert.deepStrictEqual(admin.data.user.adminNotifications,
    { usageEmail: true, failureEmail: true,
      signupEmail: true, subscriptionEmail: true });

  // Validation and auth.
  assert.strictEqual((await call('POST', '/api/account/notifications', {
    body: { usageEmail: false },
  })).status, 401);
  for (const body of [{}, { usageEmail: 'yes' }, { failureEmail: 0 }]) {
    assert.strictEqual((await call('POST', '/api/account/notifications', {
      cookie: full.cookie, body,
    })).status, 400, JSON.stringify(body));
  }
  assert.strictEqual((await call('POST', '/api/admin/notifications', {
    cookie: full.cookie, body: { usageEmail: false },
  })).status, 403);

  // Admin toggles are separate: turning admin usage off leaves the
  // same account's customer toggles untouched, and vice versa.
  const adminOff = await call('POST', '/api/admin/notifications', {
    cookie: admin.cookie, body: { usageEmail: false },
  });
  assert.strictEqual(adminOff.status, 200);
  assert.deepStrictEqual(adminOff.data.adminNotifications,
    { usageEmail: false, failureEmail: true,
      signupEmail: true, subscriptionEmail: true });
  assert.deepStrictEqual(adminOff.data.user.notifications,
    { usageEmail: true, failureEmail: true });
  const adminBackOn = await call('POST', '/api/admin/notifications', {
    cookie: admin.cookie, body: { usageEmail: true },
  });
  assert.strictEqual(adminBackOn.data.adminNotifications.usageEmail, true);

  const alertLogs = async () => {
    // Alerts are fire-and-forget; give the queue a beat to land.
    await new Promise((r) => setTimeout(r, 400));
    const r = await call('GET', '/api/admin/email?limit=100',
      { cookie: admin.cookie });
    assert.strictEqual(r.status, 200);
    return r.data.logs.filter((log) =>
      log.template === 'usageAlert' || log.template === 'failureAlert');
  };

  // At-limit customer tries again: 100% usage alert to the customer
  // and the admin, exactly once even on a second attempt.
  for (let i = 0; i < 2; i++) {
    const r = await call('POST', '/api/analyze', {
      cookie: full.cookie,
      body: { imageBase64: PNG_1PX, mimeType: 'image/png' },
    });
    assert.strictEqual(r.status, 429);
  }
  let logs = await alertLogs();
  const usageLogs = logs.filter((log) => log.template === 'usageAlert');
  assert.strictEqual(usageLogs.length, 2,
    'one customer + one admin usage alert: ' + JSON.stringify(usageLogs));
  assert.ok(usageLogs.some((log) => log.recipient === 'full@example.com'));
  assert.ok(usageLogs.some((log) => log.recipient === 'admin@example.com'));
  assert.ok(usageLogs.every((log) => /100%/.test(log.subject)));

  // Scanner failure (not configured): customer + admin failure
  // alert, throttled on the second failure within the hour.
  for (let i = 0; i < 2; i++) {
    const r = await call('POST', '/api/analyze', {
      cookie: fail.cookie,
      body: { imageBase64: PNG_1PX, mimeType: 'image/png' },
    });
    assert.strictEqual(r.status, 503);
  }
  logs = await alertLogs();
  const failureLogs = logs.filter((log) => log.template === 'failureAlert');
  assert.strictEqual(failureLogs.length, 2,
    'one customer + one admin failure alert: ' + JSON.stringify(failureLogs));
  assert.ok(failureLogs.some((log) => log.recipient === 'fail@example.com'));
  assert.ok(failureLogs.some((log) => log.recipient === 'admin@example.com'));

  // Opted-out customer gets no failure alert. The admin copy is
  // already throttled for this source and hour, so nothing new lands.
  const before = (await alertLogs()).length;
  const offFail = await call('POST', '/api/analyze', {
    cookie: off.cookie,
    body: { imageBase64: PNG_1PX, mimeType: 'image/png' },
  });
  assert.strictEqual(offFail.status, 503);
  logs = await alertLogs();
  assert.strictEqual(logs.length, before, 'no new alerts for opted-out customer');
  assert.ok(!logs.some((log) => log.recipient === 'off@example.com'));

  // Customer can turn a toggle back on; it persists on /api/auth/me.
  const turnedOn = await call('POST', '/api/account/notifications', {
    cookie: off.cookie, body: { failureEmail: true },
  });
  assert.strictEqual(turnedOn.status, 200);
  assert.deepStrictEqual(turnedOn.data.notifications,
    { usageEmail: false, failureEmail: true });
  const me = await call('GET', '/api/auth/me', { cookie: off.cookie });
  assert.deepStrictEqual(me.data.user.notifications,
    { usageEmail: false, failureEmail: true });
});
