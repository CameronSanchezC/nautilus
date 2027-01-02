// Email-code two-factor tests: code hashing, templates, and the full
// flow end to end (setup confirm, login challenge, attempt limit,
// expiry, resend cooldown, both methods, disable, admin reset).
// Sent mail is captured through a mock Resend endpoint, so tests read
// the real code out of the real email body.
// Run: node --test tests/email-2fa.test.js
process.env.INTEGRATION_SECRET_KEY = 'test-integration-secret';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const email2fa = require('../lib/email-2fa');
const emailLib = require('../lib/email');
const totp = require('../lib/totp');

test('email code: format, purpose-bound hash, template hygiene', () => {
  for (let i = 0; i < 50; i++) {
    assert.match(email2fa.generateEmailCode(), /^\d{6}$/);
  }
  const hash = email2fa.hashEmailCode('user-1', 'login', '123456');
  assert.ok(!hash.includes('123456'), 'hash does not carry the code');
  assert.strictEqual(
    email2fa.emailCodeMatches('user-1', 'login', '123456', hash), true);
  assert.strictEqual(
    email2fa.emailCodeMatches('user-1', 'login', '123457', hash), false);
  assert.strictEqual(
    email2fa.emailCodeMatches('user-1', 'setup', '123456', hash), false,
    'a login code cannot be replayed at setup');
  assert.strictEqual(
    email2fa.emailCodeMatches('user-2', 'login', '123456', hash), false,
    'a code is bound to its account');
  assert.strictEqual(email2fa.CODE_TTL_MS, 10 * 60 * 1000);
  assert.strictEqual(email2fa.MAX_ATTEMPTS, 5);
  assert.strictEqual(email2fa.RESEND_COOLDOWN_MS, 60 * 1000);

  const mail = emailLib.twoFactorCodeEmail({
    name: 'Cam', code: '123456', purpose: 'login',
  });
  assert.ok(!mail.subject.includes('123456'),
    'code never rides in the subject');
  assert.match(mail.text, /Code: 123456/);
  assert.match(mail.text, /Nautilus™/, 'plain-text sign-off keeps the mark');
  assert.match(mail.html, /Nautilus™ is our trademark\./,
    'email footer keeps the mark');
  assert.ok(!mail.text.includes('—') && !mail.html.includes('—'),
    'no em dashes');
  const notice = emailLib.securityNoticeEmail({
    name: 'Cam', method: 'email', action: 'enabled',
    appUrl: 'https://app.nautiluscx.com',
  });
  assert.match(notice.text, /Email codes were turned on/);
  assert.ok(!notice.subject.includes('™'), 'subject stays clean');
  const ids = emailLib.listEmailTemplates().map((t) => t.id);
  assert.ok(ids.includes('twoFactorCodeLogin'));
  assert.ok(ids.includes('securityNoticeEmailEnabled'));
});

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-email2fa-'));
  const port = 4600 + Math.floor(Math.random() * 400);
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    DATABASE_URL: '',
    ADMIN_EMAILS: 'admin@example.com',
    INTEGRATION_SECRET_KEY: 'test-integration-secret',
    OPENAI_API_KEY: '',
    EMAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_test',
    RESEND_API_BASE: 'http://127.0.0.1:' + mailServer.address().port,
  };
  let app = null;
  const start = async () => {
    app = spawn(process.execPath, ['server.js'], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(base + '/api/health')).ok) return;
      } catch { /* booting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('app did not boot');
  };
  const base = 'http://127.0.0.1:' + port;
  await start();
  t.after(async () => {
    if (app) app.kill();
    mailServer.close();
  });
  const restart = async () => {
    const exited = new Promise((r) => app.once('exit', r));
    app.kill();
    await exited;
    await start();
  };
  const call = async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.getSetCookie
      ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: setCookie.map((c) => c.split(';')[0]).join('; '),
    };
  };
  const codeEmailsTo = (email) => emails.filter((e) =>
    e.to[0] === email && e.subject === 'Your Nautilus sign-in code');
  const latestCode = (email) => {
    const list = codeEmailsTo(email);
    assert.ok(list.length, 'a code email was sent to ' + email);
    const match = list[list.length - 1].text.match(/Code: (\d{6})/);
    assert.ok(match, 'code email carries a 6-digit code');
    return match[1];
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Cam', company: 'Co' },
    });
    assert.strictEqual(r.status, 201, email);
    return r;
  };
  const enableEmailCodes = async (cookie, email) => {
    const setup = await call('POST', '/api/account/2fa/email/setup', {
      cookie, body: { password: 'password123' },
    });
    assert.strictEqual(setup.status, 200, 'email setup for ' + email);
    const enable = await call('POST', '/api/account/2fa/email/enable', {
      cookie, body: { code: latestCode(email) },
    });
    assert.strictEqual(enable.status, 200, 'email enable for ' + email);
    return enable;
  };
  return {
    base, call, dataDir, emails, codeEmailsTo, latestCode, signup,
    enableEmailCodes, restart,
  };
}

test('email 2fa end to end: setup, login, recovery, disable, admin reset',
  async (t) => {
    const { call, dataDir, emails, codeEmailsTo, latestCode, signup,
      enableEmailCodes } = await spawnApp(t);
    const admin = await signup('admin@example.com');
    const user = await signup('user@example.com');
    const userId = user.data.user.id;
    assert.strictEqual(user.data.user.twoFactorEnabled, false);
    assert.deepStrictEqual(user.data.user.twoFactorMethods,
      { authenticator: false, email: false });

    // Setup needs login and the right password.
    assert.strictEqual((await call('POST', '/api/account/2fa/email/setup',
      { body: { password: 'password123' } })).status, 401);
    assert.strictEqual((await call('POST', '/api/account/2fa/email/setup',
      { cookie: user.cookie, body: { password: 'wrong-password' } })).status,
      401);
    const setup = await call('POST', '/api/account/2fa/email/setup', {
      cookie: user.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(setup.status, 200);
    assert.strictEqual(setup.data.emailCodeSent, true);
    const setupCode = latestCode('user@example.com');
    assert.strictEqual(codeEmailsTo('user@example.com').length, 1);

    // Resend inside the cooldown sends nothing new.
    const resend = await call('POST', '/api/account/2fa/email/setup', {
      cookie: user.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(resend.status, 200);
    assert.strictEqual(resend.data.alreadySent, true);
    assert.ok(resend.data.retryAfterSeconds > 0);
    assert.strictEqual(codeEmailsTo('user@example.com').length, 1,
      'cooldown blocks a second send');

    // Only the hash is stored, never the plain code.
    const stored = fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');
    assert.ok(stored.includes(
      email2fa.hashEmailCode(userId, 'setup', setupCode)),
    'setup code hash is stored');
    assert.ok(!stored.includes('Code: ' + setupCode));

    // Wrong confirmation code, then the real one.
    const wrong = setupCode === '000000' ? '000001' : '000000';
    assert.strictEqual((await call('POST', '/api/account/2fa/email/enable',
      { cookie: user.cookie, body: { code: wrong } })).status, 401);
    const enable = await call('POST', '/api/account/2fa/email/enable', {
      cookie: user.cookie, body: { code: setupCode },
    });
    assert.strictEqual(enable.status, 200);
    assert.strictEqual(enable.data.user.twoFactorEnabled, true);
    assert.strictEqual(enable.data.user.emailTwoFactorEnabled, true);
    assert.strictEqual(enable.data.user.totpEnabled, false);
    assert.strictEqual(enable.data.recoveryCodes.length, 10,
      'email-first setup issues recovery codes');
    const recoveryCodes = enable.data.recoveryCodes;
    assert.ok(emails.some((e) => e.to[0] === 'user@example.com' &&
      /Email codes were turned on/.test(e.text)),
    'enabling sends an account notice');

    // The setup code cannot be reused to enable again.
    assert.strictEqual((await call('POST', '/api/account/2fa/email/enable',
      { cookie: user.cookie, body: { code: setupCode } })).status, 409);

    // Login stops at the challenge and emails a code automatically.
    await call('POST', '/api/auth/logout', { cookie: user.cookie });
    const login = await call('POST', '/api/auth/login', {
      body: { email: 'user@example.com', password: 'password123' },
    });
    assert.strictEqual(login.status, 200);
    assert.strictEqual(login.data.twoFactorRequired, true);
    assert.deepStrictEqual(login.data.twoFactorMethods,
      { authenticator: false, email: true });
    assert.strictEqual(login.data.emailCodeSent, true);
    assert.ok(!login.cookie.includes('nautilus_session='),
      'password alone does not start a session');
    assert.strictEqual((await call('GET', '/api/auth/me',
      { cookie: login.cookie })).status, 401);
    assert.strictEqual((await call('GET', '/api/dashboard',
      { cookie: login.cookie })).status, 401,
    'challenge cookie cannot reach the dashboard API');
    const loginCode = latestCode('user@example.com');
    const wrongLogin = loginCode === '000000' ? '000001' : '000000';
    assert.strictEqual((await call('POST', '/api/auth/login/2fa',
      { cookie: login.cookie, body: { code: wrongLogin } })).status, 401);
    const done = await call('POST', '/api/auth/login/2fa', {
      cookie: login.cookie, body: { code: loginCode },
    });
    assert.strictEqual(done.status, 200);
    assert.ok(done.cookie.includes('nautilus_session='));

    // Single use: the same code is dead at the next login.
    await call('POST', '/api/auth/logout', { cookie: done.cookie });
    const login2 = await call('POST', '/api/auth/login', {
      body: { email: 'user@example.com', password: 'password123' },
    });
    const loginCode2 = latestCode('user@example.com');
    if (loginCode2 !== loginCode) {
      assert.strictEqual((await call('POST', '/api/auth/login/2fa',
        { cookie: login2.cookie, body: { code: loginCode } })).status, 401,
      'used email code is dead');
    }
    // Recovery codes still work alongside email codes.
    const recoveryLogin = await call('POST', '/api/auth/login/2fa', {
      cookie: login2.cookie, body: { code: recoveryCodes[0] },
    });
    assert.strictEqual(recoveryLogin.status, 200);
    assert.strictEqual(recoveryLogin.data.user.recoveryCodesRemaining, 9);

    // Email codes are the only method, so turning them off is
    // blocked: two-factor authentication is required for everyone.
    const disable = await call('POST', '/api/account/2fa/email/disable', {
      cookie: recoveryLogin.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(disable.status, 409);
    assert.strictEqual(disable.data.code, 'two_factor_required');
    const stillOn = await call('GET', '/api/auth/me',
      { cookie: recoveryLogin.cookie });
    assert.strictEqual(stillOn.data.user.emailTwoFactorEnabled, true);
    assert.strictEqual(stillOn.data.user.recoveryCodesRemaining, 9,
      'blocked disable keeps the recovery codes');

    // The admin needs a method on too before admin APIs open.
    await enableEmailCodes(admin.cookie, 'admin@example.com');
    const detail = await call('GET', '/api/admin/users/' + userId,
      { cookie: admin.cookie });
    assert.strictEqual(detail.data.customer.emailTwoFactorEnabled, true);
    assert.strictEqual(detail.data.customer.totpEnabled, false);
    const reset = await call('POST',
      '/api/admin/users/' + userId + '/reset-2fa', { cookie: admin.cookie });
    assert.strictEqual(reset.status, 200);
    assert.strictEqual(reset.data.twoFactorEnabled, false);
    assert.strictEqual(reset.data.emailTwoFactorEnabled, false);
    assert.ok(emails.some((e) => e.to[0] === 'user@example.com' &&
      /reset by Nautilus support/.test(e.text)),
    'admin reset sends an account notice');
    await call('POST', '/api/auth/logout',
      { cookie: recoveryLogin.cookie });
    const rescued = await call('POST', '/api/auth/login', {
      body: { email: 'user@example.com', password: 'password123' },
    });
    assert.ok(rescued.cookie.includes('nautilus_session='),
      'admin reset lets them log in again');
    assert.strictEqual(rescued.data.twoFactorSetupRequired, true,
      'but the session is setup-only until a method is back on');
    const blocked = await call('GET', '/api/dashboard',
      { cookie: rescued.cookie });
    assert.strictEqual(blocked.status, 403);
    assert.strictEqual(blocked.data.code, 'two_factor_setup_required');
  });

test('email 2fa: attempt limit, expiry, resend after cooldown',
  async (t) => {
    const { call, dataDir, codeEmailsTo, latestCode, signup,
      enableEmailCodes, restart } = await spawnApp(t);
    const user = await signup('user@example.com');
    await enableEmailCodes(user.cookie, 'user@example.com');
    await call('POST', '/api/auth/logout', { cookie: user.cookie });

    // Five wrong codes kill the code and the challenge.
    const login = await call('POST', '/api/auth/login', {
      body: { email: 'user@example.com', password: 'password123' },
    });
    const code = latestCode('user@example.com');
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) {
      assert.strictEqual((await call('POST', '/api/auth/login/2fa',
        { cookie: login.cookie, body: { code: wrong } })).status, 401);
    }
    const fifth = await call('POST', '/api/auth/login/2fa',
      { cookie: login.cookie, body: { code: wrong } });
    assert.strictEqual(fifth.status, 401);
    assert.strictEqual(fifth.data.code, 'two_factor_expired');

    // Fresh login sends a fresh code (the dead one left no cooldown).
    const login2 = await call('POST', '/api/auth/login', {
      body: { email: 'user@example.com', password: 'password123' },
    });
    assert.strictEqual(login2.data.emailCodeSent, true);
    const code2 = latestCode('user@example.com');

    // Expire the stored code, restart, and it no longer verifies.
    const storePath = path.join(dataDir, 'store.json');
    const editStore = (fn) => {
      const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      fn(data);
      fs.writeFileSync(storePath, JSON.stringify(data, null, 2));
    };
    editStore((data) => {
      for (const record of data.emailTwoFactorCodes) {
        record.expires_at = new Date(Date.now() - 1000).toISOString();
      }
    });
    await restart();
    assert.strictEqual((await call('POST', '/api/auth/login/2fa',
      { cookie: login2.cookie, body: { code: code2 } })).status, 401,
    'expired code is rejected');

    // Resend from the challenge step sends a working code.
    const before = codeEmailsTo('user@example.com').length;
    const resend = await call('POST', '/api/auth/login/2fa/email',
      { cookie: login2.cookie, body: {} });
    assert.strictEqual(resend.status, 200);
    assert.strictEqual(codeEmailsTo('user@example.com').length, before + 1);
    const code3 = latestCode('user@example.com');

    // Immediate resend is cooldown-blocked; after 60s it sends again
    // and the replaced code stops working.
    const blocked = await call('POST', '/api/auth/login/2fa/email',
      { cookie: login2.cookie, body: {} });
    assert.strictEqual(blocked.data.alreadySent, true);
    assert.strictEqual(codeEmailsTo('user@example.com').length, before + 1);
    editStore((data) => {
      for (const record of data.emailTwoFactorCodes) {
        record.last_sent_at =
          new Date(Date.now() - 61000).toISOString();
      }
    });
    await restart();
    const resent = await call('POST', '/api/auth/login/2fa/email',
      { cookie: login2.cookie, body: {} });
    assert.strictEqual(resent.status, 200);
    assert.strictEqual(resent.data.alreadySent, false);
    assert.strictEqual(codeEmailsTo('user@example.com').length, before + 2);
    const code4 = latestCode('user@example.com');
    if (code4 !== code3) {
      assert.strictEqual((await call('POST', '/api/auth/login/2fa',
        { cookie: login2.cookie, body: { code: code3 } })).status, 401,
      'replaced code is dead');
    }
    const done = await call('POST', '/api/auth/login/2fa', {
      cookie: login2.cookie, body: { code: code4 },
    });
    assert.strictEqual(done.status, 200);
    assert.ok(done.cookie.includes('nautilus_session='));
  });

test('email 2fa: both methods, email instead, per-method disable',
  async (t) => {
    const { call, codeEmailsTo, latestCode, signup,
      enableEmailCodes } = await spawnApp(t);
    const user = await signup('both@example.com');

    // Authenticator first, then email codes keep its recovery set.
    const setup = await call('POST', '/api/account/2fa/setup', {
      cookie: user.cookie, body: { password: 'password123' },
    });
    const secret = setup.data.secret;
    const enableTotp = await call('POST', '/api/account/2fa/enable', {
      cookie: user.cookie, body: { code: totp.totp(secret) },
    });
    assert.strictEqual(enableTotp.status, 200);
    const recoveryCodes = enableTotp.data.recoveryCodes;
    const enableEmail = await enableEmailCodes(
      user.cookie, 'both@example.com');
    assert.deepStrictEqual(enableEmail.data.recoveryCodes, [],
      'existing recovery codes are kept, not replaced');
    assert.strictEqual(enableEmail.data.user.recoveryCodesRemaining, 10);
    assert.deepStrictEqual(enableEmail.data.user.twoFactorMethods,
      { authenticator: true, email: true });

    // Login asks for the authenticator; no email code is sent until
    // the user asks for one instead.
    await call('POST', '/api/auth/logout', { cookie: user.cookie });
    const sentBefore = codeEmailsTo('both@example.com').length;
    const login = await call('POST', '/api/auth/login', {
      body: { email: 'both@example.com', password: 'password123' },
    });
    assert.deepStrictEqual(login.data.twoFactorMethods,
      { authenticator: true, email: true });
    assert.strictEqual(login.data.emailCodeSent, false);
    assert.strictEqual(codeEmailsTo('both@example.com').length, sentBefore,
      'no email code until requested');
    const instead = await call('POST', '/api/auth/login/2fa/email',
      { cookie: login.cookie, body: {} });
    assert.strictEqual(instead.status, 200);
    assert.strictEqual(codeEmailsTo('both@example.com').length,
      sentBefore + 1);
    const emailLogin = await call('POST', '/api/auth/login/2fa', {
      cookie: login.cookie, body: { code: latestCode('both@example.com') },
    });
    assert.strictEqual(emailLogin.status, 200,
      'email code works as the alternative at login');

    // Authenticator still works on its own.
    await call('POST', '/api/auth/logout', { cookie: emailLogin.cookie });
    const login2 = await call('POST', '/api/auth/login', {
      body: { email: 'both@example.com', password: 'password123' },
    });
    const nextCode = totp.hotp(secret, totp.counterFor(Date.now()) + 1);
    const totpLogin = await call('POST', '/api/auth/login/2fa', {
      cookie: login2.cookie, body: { code: nextCode },
    });
    assert.strictEqual(totpLogin.status, 200);

    // Email codes can be turned off with a change code alone, and
    // the authenticator (plus recovery codes) stays on.
    const change = await call('POST', '/api/account/2fa/email/code', {
      cookie: totpLogin.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(change.status, 200);
    const disableEmail = await call('POST',
      '/api/account/2fa/email/disable', {
        cookie: totpLogin.cookie,
        body: { code: latestCode('both@example.com') },
      });
    assert.strictEqual(disableEmail.status, 200);
    assert.strictEqual(disableEmail.data.user.emailTwoFactorEnabled, false);
    assert.strictEqual(disableEmail.data.user.totpEnabled, true);
    assert.strictEqual(disableEmail.data.user.twoFactorEnabled, true);
    assert.strictEqual(disableEmail.data.user.recoveryCodesRemaining, 10);

    // The authenticator is now the last method, so turning it off
    // is blocked and the recovery code is not consumed.
    const disableTotp = await call('POST', '/api/account/2fa/disable', {
      cookie: totpLogin.cookie,
      body: { password: 'password123', code: recoveryCodes[0] },
    });
    assert.strictEqual(disableTotp.status, 409);
    assert.strictEqual(disableTotp.data.code, 'two_factor_required');
    const meAfter = await call('GET', '/api/auth/me',
      { cookie: totpLogin.cookie });
    assert.strictEqual(meAfter.data.user.twoFactorEnabled, true);
    assert.strictEqual(meAfter.data.user.recoveryCodesRemaining, 10);

    // Email first, then authenticator: recovery set is still shared.
    const second = await signup('second@example.com');
    const emailFirst = await enableEmailCodes(
      second.cookie, 'second@example.com');
    assert.strictEqual(emailFirst.data.recoveryCodes.length, 10);
    const setup2 = await call('POST', '/api/account/2fa/setup', {
      cookie: second.cookie, body: { password: 'password123' },
    });
    assert.strictEqual(setup2.status, 200,
      'authenticator setup is allowed with email codes on');
    const enable2 = await call('POST', '/api/account/2fa/enable', {
      cookie: second.cookie, body: { code: totp.totp(setup2.data.secret) },
    });
    assert.strictEqual(enable2.status, 200);
    assert.deepStrictEqual(enable2.data.recoveryCodes, []);
    assert.strictEqual(enable2.data.user.recoveryCodesRemaining, 10);
    assert.deepStrictEqual(enable2.data.user.twoFactorMethods,
      { authenticator: true, email: true });
  });

test('email 2fa UI: login alternative, dashboard methods, admin methods',
  () => {
    const login = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
    assert.match(login, /Email me a code instead/);
    assert.match(login, /\/api\/auth\/login\/2fa\/email/);
    assert.match(login, /twoFactorMethods/);
    const dashboard = fs.readFileSync(
      path.join(root, 'public/dashboard.html'), 'utf8');
    assert.match(dashboard, /Email codes/);
    assert.match(dashboard, /\/api\/account\/2fa\/email\/setup/);
    assert.match(dashboard, /\/api\/account\/2fa\/email\/enable/);
    assert.match(dashboard, /\/api\/account\/2fa\/email\/disable/);
    assert.match(dashboard, /Turn off authenticator/);
    assert.match(dashboard, /Turn off email codes/);
    const admin = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
    assert.match(admin, /emailTwoFactorEnabled/);
    assert.match(admin, /email codes/);
    for (const html of [login, dashboard, admin]) {
      assert.ok(!html.includes('—'), 'no em dashes');
    }
  });
