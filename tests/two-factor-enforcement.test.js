// Required two-factor authentication: every account (Free, paid,
// team seat, site admin) gets a setup-only session until a method
// is on. Dashboard/admin pages redirect to setup, session APIs
// return 403 two_factor_setup_required, machine endpoints keep
// working, and the last method cannot be turned off.
// Run: node --test tests/two-factor-enforcement.test.js
process.env.INTEGRATION_SECRET_KEY = 'test-integration-secret';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const auth = require('../lib/auth');
const totp = require('../lib/totp');
const { enableAuthenticator } = require('./helpers/two-factor');

async function spawnApp(t) {
  const emails = [];
  const mailServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      emails.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'email_' + emails.length }));
    });
  });
  await new Promise((r) => mailServer.listen(0, '127.0.0.1', r));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-2fa-req-'));
  const passwordHash = await auth.hashPassword('password123');
  const now = new Date().toISOString();
  const mkUser = (id, email, extra = {}) => ({
    id, email, password_hash: passwordHash, name: 'Test', company: 'Co',
    plan: 'free', checks_limit: 20, is_suspended: false,
    email_verified_at: now, created_at: now, ...extra,
  });
  const rawKey = 'naut_live_testkeyfortwoFactorEnforcement';
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    unlocks: [], waitlist: [], sessions: [], checks: [],
    checkFeedback: [], userCheckFeedback: [],
    apiKeys: [{
      id: 'key-1', user_id: 'paid-1', name: 'API',
      key_hash: auth.hashToken(rawKey),
      key_prefix: rawKey.slice(0, 14), last4: rawKey.slice(-4),
      created_at: now, last_used_at: null, revoked_at: null,
    }],
    gorgiasConnections: [], emailLogs: [], totpChallenges: [],
    demoCapHits: [], notificationEvents: [], teamInvites: [],
    settings: {},
    users: [
      mkUser('admin-1', 'admin@example.com'),
      mkUser('paid-1', 'paid@example.com',
        { plan: 'starter', checks_limit: 1000 }),
      mkUser('seat-1', 'seat@example.com',
        { team_owner_id: 'paid-1', team_role: 'member' }),
      mkUser('free-1', 'free@example.com'),
    ],
  }));

  const port = 34000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port),
      DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: '',
      ADMIN_EMAILS: 'admin@example.com',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test',
      RESEND_API_BASE: 'http://127.0.0.1:' + mailServer.address().port,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mailServer.close(); });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body, headers } = {}) => {
    const res = await fetch(base + apiPath, {
      method, redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(headers || {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie') || '';
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: setCookie.split(';')[0],
      location: res.headers.get('location'),
    };
  };
  const login = async (email) => {
    const r = await call('POST', '/api/auth/login',
      { body: { email, password: 'password123' } });
    assert.strictEqual(r.status, 200, email);
    return r;
  };
  const latestCode = (email) => {
    const list = emails.filter((e) => e.to[0] === email &&
      e.subject === 'Your Nautilus sign-in code');
    assert.ok(list.length, 'code email sent to ' + email);
    return list[list.length - 1].text.match(/Code: (\d{6})/)[1];
  };
  return { base, call, login, latestCode, rawKey };
}

function assertSetupBlocked(r, label) {
  assert.strictEqual(r.status, 403, label);
  assert.strictEqual(r.data.code, 'two_factor_setup_required', label);
  assert.strictEqual(r.data.twoFactorSetupRequired, true, label);
}

test('setup-only session: free, paid, seat, and admin are all gated',
  async (t) => {
    const { base, call, login, latestCode, rawKey } = await spawnApp(t);

    // New signup lands on setup first.
    const signup = await call('POST', '/api/auth/signup', {
      body: {
        email: 'new@example.com', password: 'password123',
        name: 'New', company: 'Co',
      },
    });
    assert.strictEqual(signup.status, 201);
    assert.strictEqual(signup.data.twoFactorSetupRequired, true);
    assert.strictEqual(signup.data.user.twoFactorSetupRequired, true);

    for (const email of ['free@example.com', 'paid@example.com',
      'seat@example.com', 'admin@example.com']) {
      const r = await login(email);
      assert.strictEqual(r.data.twoFactorSetupRequired, true, email);
      assert.ok(r.cookie.includes('nautilus_session='), email);
    }

    const free = await login('free@example.com');
    // Minimal status only: no usage, plan, or billing detail.
    const me = await call('GET', '/api/auth/me', { cookie: free.cookie });
    assert.strictEqual(me.status, 200);
    assert.strictEqual(me.data.twoFactorSetupRequired, true);
    assert.strictEqual(me.data.user.email, 'free@example.com');
    assert.strictEqual(me.data.usage, undefined);
    assert.strictEqual(me.data.user.plan, undefined);
    assert.strictEqual(me.data.user.team, undefined);

    // Every session API is blocked, including the dashboard check.
    for (const [method, apiPath, body] of [
      ['GET', '/api/dashboard', undefined],
      ['GET', '/api/team', undefined],
      ['GET', '/api/keys', undefined],
      ['POST', '/api/billing/checkout', { plan: 'starter' }],
      ['POST', '/api/billing/portal', {}],
      ['POST', '/api/account/profile', { name: 'Nope' }],
      ['POST', '/api/analyze', { imageBase64: 'x', mimeType: 'image/jpeg' }],
      ['POST', '/api/auth/resend-verification', {}],
      ['GET', '/api/admin/overview', undefined],
    ]) {
      assertSetupBlocked(
        await call(method, apiPath, { cookie: free.cookie, body }),
        method + ' ' + apiPath);
    }

    // Pages redirect to setup, keeping the destination.
    const dash = await fetch(base + '/dashboard',
      { redirect: 'manual', headers: { Cookie: free.cookie } });
    assert.strictEqual(dash.status, 302);
    assert.strictEqual(dash.headers.get('location'),
      '/two-factor-setup?next=/dashboard');
    await dash.text();
    const admin = await login('admin@example.com');
    const adminPage = await fetch(base + '/admin',
      { redirect: 'manual', headers: { Cookie: admin.cookie } });
    assert.strictEqual(adminPage.status, 302);
    assert.strictEqual(adminPage.headers.get('location'),
      '/two-factor-setup?next=/admin');
    await adminPage.text();
    assertSetupBlocked(await call('GET', '/api/admin/overview',
      { cookie: admin.cookie }), 'admin overview gated');

    // The setup page itself serves for a setup-only session, and
    // sends anonymous visitors to login.
    const setupPage = await fetch(base + '/two-factor-setup?next=/dashboard',
      { headers: { Cookie: free.cookie } });
    assert.strictEqual(setupPage.status, 200);
    const setupHtml = await setupPage.text();
    assert.match(setupHtml, /Set up two-factor authentication/);
    assert.match(setupHtml,
      /It protects your account and customer data/);
    assert.match(setupHtml, /I saved these recovery codes/);
    const anonSetup = await fetch(base + '/two-factor-setup',
      { redirect: 'manual' });
    assert.strictEqual(anonSetup.status, 302);
    assert.strictEqual(anonSetup.headers.get('location'), '/login');
    await anonSetup.text();

    // Machine endpoints are not human logins: the paid account's
    // API key keeps working while its owner is setup-only, even
    // with the session cookie riding along.
    const paid = await login('paid@example.com');
    const machine = await call('POST', '/api/v1/check', {
      cookie: paid.cookie,
      headers: { Authorization: 'Bearer ' + rawKey },
      body: {},
    });
    assert.strictEqual(machine.status, 400);
    assert.strictEqual(machine.data.code, 'no_image');
    const gorgiasMachine = await call('POST', '/api/v1/gorgias/check', {
      cookie: paid.cookie,
      headers: { Authorization: 'Bearer ' + rawKey },
      body: {},
    });
    assert.strictEqual(gorgiasMachine.status, 400);
    assert.strictEqual(gorgiasMachine.data.code, 'no_image');

    // Logout works from a setup-only session, and the next login
    // is setup-only again (not bricked, not silently let in).
    assert.strictEqual((await call('POST', '/api/auth/logout',
      { cookie: free.cookie })).status, 200);
    const freeAgain = await login('free@example.com');
    assert.strictEqual(freeAgain.data.twoFactorSetupRequired, true);

    // Email-code setup unlocks the same session.
    const emailSetup = await call('POST', '/api/account/2fa/email/setup', {
      cookie: freeAgain.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(emailSetup.status, 200);
    const emailEnable = await call('POST', '/api/account/2fa/email/enable', {
      cookie: freeAgain.cookie,
      body: { code: latestCode('free@example.com') },
    });
    assert.strictEqual(emailEnable.status, 200);
    assert.strictEqual(emailEnable.data.recoveryCodes.length, 10);
    assert.strictEqual((await call('GET', '/api/dashboard',
      { cookie: freeAgain.cookie })).status, 200,
    'dashboard opens once a method is on');

    // The last method cannot be turned off.
    const disable = await call('POST', '/api/account/2fa/email/disable', {
      cookie: freeAgain.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(disable.status, 409);
    assert.strictEqual(disable.data.code, 'two_factor_required');

    // Authenticator setup unlocks paid, seat, and admin sessions.
    await enableAuthenticator(call, paid.cookie, 'paid@example.com');
    assert.strictEqual((await call('GET', '/api/dashboard',
      { cookie: paid.cookie })).status, 200);
    const seat = await login('seat@example.com');
    await enableAuthenticator(call, seat.cookie, 'seat@example.com');
    assert.strictEqual((await call('GET', '/api/dashboard',
      { cookie: seat.cookie })).status, 200);
    await enableAuthenticator(call, admin.cookie, 'admin@example.com');
    assert.strictEqual((await call('GET', '/api/admin/overview',
      { cookie: admin.cookie })).status, 200);

    // Existing two-factor login is unchanged: password stops at
    // the challenge, a recovery code finishes it.
    await call('POST', '/api/auth/logout', { cookie: paid.cookie });
    const challenge = await login('paid@example.com');
    assert.strictEqual(challenge.data.twoFactorRequired, true);
    assert.ok(!challenge.cookie.includes('nautilus_session='));

    // Admin reset clears methods and the next login is setup-only.
    const reset = await call('POST', '/api/admin/users/paid-1/reset-2fa',
      { cookie: admin.cookie, body: {} });
    assert.strictEqual(reset.status, 200);
    const rescued = await login('paid@example.com');
    assert.strictEqual(rescued.data.twoFactorSetupRequired, true);
    assertSetupBlocked(await call('GET', '/api/dashboard',
      { cookie: rescued.cookie }), 'dashboard after admin reset');
    // And setup works again from there: no bricked account.
    const setup = await call('POST', '/api/account/2fa/setup', {
      cookie: rescued.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(setup.status, 200);
    const enable = await call('POST', '/api/account/2fa/enable', {
      cookie: rescued.cookie, body: { code: totp.totp(setup.data.secret) },
    });
    assert.strictEqual(enable.status, 200);
    assert.strictEqual((await call('GET', '/api/dashboard',
      { cookie: rescued.cookie })).status, 200);
  });

test('enforcement copy: required everywhere, no optional wording', () => {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const dashboard = read('public/dashboard.html');
  assert.ok(!dashboard.includes('Optional. Adds a code'));
  assert.ok(!dashboard.includes('Optional. We email'));
  assert.match(dashboard,
    /Two-factor authentication is required for every account/);
  assert.match(dashboard, /two_factor_setup_required/);
  const setup = read('public/two-factor-setup.html');
  assert.match(setup, /Required for every Nautilus account/);
  assert.match(setup, /\/api\/account\/2fa\/setup/);
  assert.match(setup, /\/api\/account\/2fa\/email\/setup/);
  assert.ok(!setup.includes('—'), 'no em dashes');
  const admin = read('public/admin.html');
  assert.match(admin,
    /must set up two-factor again before they can open their dashboard/);
  for (const page of ['login', 'signup', 'accept-invite']) {
    assert.match(read('public/' + page + '.html'),
      /two-factor-setup/, page + ' routes to setup');
  }
});
