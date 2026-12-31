// Magic sign-in link tests: generic request response, two-factor
// challenge and setup-only landing, single use, tamper, cooldown,
// suspended/deleted accounts, password-reset invalidation, editor
// override, and recipient-log redaction. The link replaces the
// password step and proves the inbox, so it satisfies email-code
// two-factor; an authenticator, when set, is still required and
// email codes cannot bypass that challenge.
// Run: node --test tests/magic-link.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator } = require('./helpers/two-factor');
const totp = require('../lib/totp');
const auth = require('../lib/auth');

const root = path.join(__dirname, '..');
process.env.DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'nautilus-magic-store-'));
delete process.env.DATABASE_URL;
const { FileStore } = require('../lib/store');

test('file store: magic link expiry, replacement, single use', async () => {
  const store = new FileStore();
  const user = await store.createUser({
    email: 'magic@example.com', passwordHash: 'x', name: 'Magic',
    company: 'Co',
  });
  const future = new Date(Date.now() + 15 * 60 * 1000);
  await store.createMagicLoginLink(
    user.id, auth.hashToken('first-token'), future);
  const state = await store.getMagicLoginLinkState(user.id);
  assert.ok(state.expiresAt && state.lastSentAt);
  // A fresh link invalidates the previous one.
  await store.createMagicLoginLink(
    user.id, auth.hashToken('second-token'), future);
  assert.strictEqual(
    await store.consumeMagicLoginLink(auth.hashToken('first-token')), null);
  const consumed = await store.consumeMagicLoginLink(
    auth.hashToken('second-token'));
  assert.strictEqual(consumed.email, 'magic@example.com');
  assert.ok(consumed.emailVerified, 'consuming proves the inbox');
  assert.strictEqual(
    await store.consumeMagicLoginLink(auth.hashToken('second-token')), null,
    'single use');
  // Expired links do not consume.
  await store.createMagicLoginLink(user.id, auth.hashToken('old-token'),
    new Date(Date.now() - 1000));
  assert.strictEqual(
    await store.consumeMagicLoginLink(auth.hashToken('old-token')), null);
  // Password reset issuance and suspension kill a live link.
  await store.createMagicLoginLink(
    user.id, auth.hashToken('third-token'), future);
  await store.createPasswordReset(
    user.id, auth.hashToken('reset-token'), future);
  assert.strictEqual(
    await store.consumeMagicLoginLink(auth.hashToken('third-token')), null);
  await store.createMagicLoginLink(
    user.id, auth.hashToken('fourth-token'), future);
  await store.setUserSuspended(user.id, true);
  assert.strictEqual(
    await store.consumeMagicLoginLink(auth.hashToken('fourth-token')), null);
});

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-magic-'));
  const appPort = 33000 + Math.floor(Math.random() * 2000);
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
      APP_URL: 'http://127.0.0.1:' + appPort,
      EMAIL_PROVIDER: 'auto',
      RESEND_API_KEY: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
      ...extraEnv,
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
    const setCookie = res.headers.get('set-cookie') || '';
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: setCookie ? setCookie.split(';')[0] : cookie,
    };
  };
  return { base, call };
}

test('magic link login end to end', async (t) => {
  const sent = [];
  const resend = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      sent.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'email_' + sent.length }));
    });
  });
  await new Promise((r) => resend.listen(0, '127.0.0.1', r));
  t.after(() => resend.close());
  const { call } = await spawnApp(t, {
    RESEND_API_KEY: 're_test_key',
    RESEND_API_BASE: 'http://127.0.0.1:' + resend.address().port,
  });
  const mailsTo = (email) => sent.filter((m) => m.to.includes(email));
  const linkToken = (mail) => {
    const match = mail.text.match(/magic-login\?token=([^\s]+)/);
    assert.ok(match, 'magic link in mail to ' + mail.to);
    return decodeURIComponent(match[1]);
  };
  const signup = async (email, name) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name, company: 'Co' },
    });
    assert.strictEqual(r.status, 201, email);
    return r;
  };

  const admin = await signup('admin@example.com', 'Admin');
  await enableAuthenticator(call, admin.cookie, 'admin@example.com');

  // Editor override applies to the sign-in link template.
  const saved = await call('POST', '/api/admin/email/templates/signInLink', {
    cookie: admin.cookie,
    body: {
      subject: 'Your sign-in link, {{name}}',
      body: 'Hi {{name}},\n\nTap the button to sign in. It works once and expires in 15 minutes.',
    },
  });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.data));

  // User with authenticator two-factor on.
  const user = await signup('user@example.com', 'Cam User');
  const setup = await call('POST', '/api/account/2fa/setup', {
    cookie: user.cookie, body: { password: 'password123' },
  });
  assert.strictEqual(setup.status, 200);
  const secret = setup.data.secret;
  const enabled = await call('POST', '/api/account/2fa/enable', {
    cookie: user.cookie, body: { code: totp.totp(secret) },
  });
  assert.strictEqual(enabled.status, 200);

  // Generic response: unknown and known emails answer identically,
  // and the unknown request creates no account and sends no mail.
  const unknown = await call('POST', '/api/auth/magic-link', {
    body: { email: 'ghost@example.com' },
  });
  assert.strictEqual(unknown.status, 200);
  assert.strictEqual(mailsTo('ghost@example.com').length, 0);
  const known = await call('POST', '/api/auth/magic-link', {
    body: { email: 'user@example.com' },
  });
  assert.strictEqual(known.status, 200);
  assert.deepStrictEqual(known.data, unknown.data);
  const linkMail = mailsTo('user@example.com')
    .find((m) => /sign-in link/i.test(m.subject));
  assert.ok(linkMail, 'sign-in link mail captured');
  assert.strictEqual(linkMail.subject, 'Your sign-in link, Cam');
  assert.ok(linkMail.text.includes('Tap the button to sign in.'));
  assert.ok(linkMail.text.includes('Nautilus™'));
  assert.ok(linkMail.html.includes('Nautilus™ is our trademark.'));
  const token = linkToken(linkMail);

  // Resend cooldown: an immediate second request sends nothing new
  // and the first link stays valid.
  const again = await call('POST', '/api/auth/magic-link', {
    body: { email: 'user@example.com' },
  });
  assert.deepStrictEqual(again.data, unknown.data);
  assert.strictEqual(mailsTo('user@example.com')
    .filter((m) => /sign-in link/i.test(m.subject)).length, 1);

  // Tampering fails without burning the real link.
  const tampered = await call('POST', '/api/auth/magic-link/consume', {
    body: { token: token + 'x' },
  });
  assert.strictEqual(tampered.status, 400);
  assert.strictEqual(tampered.data.code, 'magic_link_invalid');

  // Consuming lands on the two-factor challenge, not a session.
  const consumed = await call('POST', '/api/auth/magic-link/consume', {
    body: { token },
  });
  assert.strictEqual(consumed.status, 200, JSON.stringify(consumed.data));
  assert.strictEqual(consumed.data.twoFactorRequired, true);
  assert.strictEqual(consumed.data.twoFactorMethods.authenticator, true);
  assert.strictEqual(consumed.data.twoFactorMethods.email, false);
  assert.strictEqual((await call('GET', '/api/auth/me',
    { cookie: consumed.cookie })).status, 401,
    'challenge cookie is not a session');
  // Recovery code: the authenticator code from setup is in the same
  // time window and replay protection rightly rejects it twice.
  const verified = await call('POST', '/api/auth/login/2fa', {
    cookie: consumed.cookie,
    body: { code: enabled.data.recoveryCodes[0] },
  });
  assert.strictEqual(verified.status, 200, JSON.stringify(verified.data));
  assert.strictEqual((await call('GET', '/api/auth/me',
    { cookie: verified.cookie })).status, 200);

  // Single use: replaying the link fails.
  const replay = await call('POST', '/api/auth/magic-link/consume', {
    body: { token },
  });
  assert.strictEqual(replay.status, 400);

  // Recipient log names the template and recipient, never the token.
  const logs = await call('GET',
    '/api/admin/email?q=user@example.com&template=signInLink&status=sent',
    { cookie: admin.cookie });
  assert.strictEqual(logs.status, 200);
  assert.strictEqual(logs.data.logs.length, 1);
  assert.strictEqual(logs.data.logs[0].templateLabel, 'Sign-in link');
  assert.strictEqual(logs.data.logs[0].recipient, 'user@example.com');
  assert.ok(!JSON.stringify(logs.data).includes(token),
    'token never reaches the log');
  const summary = logs.data.templates.find((x) => x.id === 'signInLink');
  assert.strictEqual(summary.customized, true);
  assert.strictEqual(summary.lastRecipient, 'user@example.com');

  // Reset the override; defaults return.
  const reset = await call('POST',
    '/api/admin/email/templates/signInLink/reset',
    { cookie: admin.cookie, body: {} });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.data.preview.subject, 'Your Nautilus sign-in link');

  // Setup-only path: an account with no two-factor method lands on
  // setup, exactly like password login. The earlier unknown-email
  // request created nothing, so this signup still works.
  const fresh = await signup('ghost@example.com', 'Ghost User');
  assert.ok(fresh.data.user.id);
  await call('POST', '/api/auth/magic-link', {
    body: { email: 'ghost@example.com' },
  });
  const freshToken = linkToken(mailsTo('ghost@example.com')
    .find((m) => /sign-in link/i.test(m.subject)));
  const freshConsume = await call('POST', '/api/auth/magic-link/consume', {
    body: { token: freshToken },
  });
  assert.strictEqual(freshConsume.status, 200);
  assert.strictEqual(freshConsume.data.twoFactorSetupRequired, true);
  const me = await call('GET', '/api/auth/me',
    { cookie: freshConsume.cookie });
  assert.strictEqual(me.data.twoFactorSetupRequired, true);
  assert.strictEqual((await call('GET', '/api/dashboard',
    { cookie: freshConsume.cookie })).status, 403);

  // Password reset issuance invalidates a live link.
  const resetUser = await signup('reset@example.com', 'Reset User');
  await enableAuthenticator(call, resetUser.cookie, 'reset@example.com');
  await call('POST', '/api/auth/magic-link', {
    body: { email: 'reset@example.com' },
  });
  const resetToken = linkToken(mailsTo('reset@example.com')
    .find((m) => /sign-in link/i.test(m.subject)));
  await call('POST', '/api/auth/forgot-password', {
    body: { email: 'reset@example.com' },
  });
  assert.strictEqual((await call('POST', '/api/auth/magic-link/consume', {
    body: { token: resetToken },
  })).status, 400, 'reset issuance kills the link');

  // Suspended accounts get no link, and suspension kills a live one.
  const suspended = await signup('suspended@example.com', 'Sue User');
  await call('POST', '/api/auth/magic-link', {
    body: { email: 'suspended@example.com' },
  });
  const suspendedToken = linkToken(mailsTo('suspended@example.com')
    .find((m) => /sign-in link/i.test(m.subject)));
  const suspend = await call('POST',
    '/api/admin/users/' + suspended.data.user.id + '/suspend',
    { cookie: admin.cookie, body: { suspended: true } });
  assert.strictEqual(suspend.status, 200);
  assert.strictEqual((await call('POST', '/api/auth/magic-link/consume', {
    body: { token: suspendedToken },
  })).status, 400, 'suspension kills the link');
  const mailCount = mailsTo('suspended@example.com').length;
  const suspendedRequest = await call('POST', '/api/auth/magic-link', {
    body: { email: 'suspended@example.com' },
  });
  assert.deepStrictEqual(suspendedRequest.data, unknown.data);
  assert.strictEqual(mailsTo('suspended@example.com').length, mailCount,
    'no mail to a suspended account');

  // Deleted accounts cannot use a link.
  const deleted = await signup('deleted@example.com', 'Del User');
  await call('POST', '/api/auth/magic-link', {
    body: { email: 'deleted@example.com' },
  });
  const deletedToken = linkToken(mailsTo('deleted@example.com')
    .find((m) => /sign-in link/i.test(m.subject)));
  const del = await call('POST',
    '/api/admin/users/' + deleted.data.user.id + '/delete',
    { cookie: admin.cookie, body: {} });
  assert.strictEqual(del.status, 200, JSON.stringify(del.data));
  assert.strictEqual((await call('POST', '/api/auth/magic-link/consume', {
    body: { token: deletedToken },
  })).status, 400);

  // Email-code-only account: password login still asks for the
  // emailed code, but a magic link proves the inbox by itself and
  // lands straight in a session with no second code email.
  const codeMailsTo = (email) => mailsTo(email)
    .filter((m) => m.subject === 'Your Nautilus sign-in code');
  const latestCode = (email) => {
    const list = codeMailsTo(email);
    assert.ok(list.length, 'code mail to ' + email);
    return list[list.length - 1].text.match(/Code: (\d{6})/)[1];
  };
  const enableEmailCodes = async (cookie, email) => {
    const setup = await call('POST', '/api/account/2fa/email/setup', {
      cookie, body: { password: 'password123' },
    });
    assert.strictEqual(setup.status, 200, JSON.stringify(setup.data));
    const enable = await call('POST', '/api/account/2fa/email/enable', {
      cookie, body: { code: latestCode(email) },
    });
    assert.strictEqual(enable.status, 200, JSON.stringify(enable.data));
    return enable;
  };
  const emailOnly = await signup('emailonly@example.com', 'Email Only');
  await enableEmailCodes(emailOnly.cookie, 'emailonly@example.com');
  const pwLogin = await call('POST', '/api/auth/login', {
    body: { email: 'emailonly@example.com', password: 'password123' },
  });
  assert.strictEqual(pwLogin.data.twoFactorRequired, true,
    'password login still requires the email code');
  assert.strictEqual(pwLogin.data.emailCodeSent, true);
  assert.deepStrictEqual(pwLogin.data.twoFactorMethods,
    { authenticator: false, email: true });
  const pwDone = await call('POST', '/api/auth/login/2fa', {
    cookie: pwLogin.cookie,
    body: { code: latestCode('emailonly@example.com') },
  });
  assert.strictEqual(pwDone.status, 200, JSON.stringify(pwDone.data));
  const codesBefore = codeMailsTo('emailonly@example.com').length;
  await call('POST', '/api/auth/magic-link', {
    body: { email: 'emailonly@example.com' },
  });
  const emailOnlyToken = linkToken(mailsTo('emailonly@example.com')
    .find((m) => /sign-in link/i.test(m.subject)));
  const emailOnlyConsume = await call(
    'POST', '/api/auth/magic-link/consume',
    { body: { token: emailOnlyToken } });
  assert.strictEqual(emailOnlyConsume.status, 200,
    JSON.stringify(emailOnlyConsume.data));
  assert.ok(!emailOnlyConsume.data.twoFactorRequired,
    'magic link satisfies email-code two-factor');
  assert.strictEqual((await call('GET', '/api/auth/me',
    { cookie: emailOnlyConsume.cookie })).status, 200,
    'full session, no code step');
  assert.strictEqual(codeMailsTo('emailonly@example.com').length,
    codesBefore, 'no second code email after the link');

  // Both methods on: the link still owes the authenticator, and
  // an email code is neither offered nor issued for that
  // challenge. A recovery code finishes it.
  const both = await signup('both@example.com', 'Both Methods');
  const bothAuth = await enableAuthenticator(
    call, both.cookie, 'both@example.com');
  await enableEmailCodes(both.cookie, 'both@example.com');
  await call('POST', '/api/auth/magic-link', {
    body: { email: 'both@example.com' },
  });
  const bothToken = linkToken(mailsTo('both@example.com')
    .find((m) => /sign-in link/i.test(m.subject)));
  const bothConsume = await call('POST', '/api/auth/magic-link/consume',
    { body: { token: bothToken } });
  assert.strictEqual(bothConsume.status, 200,
    JSON.stringify(bothConsume.data));
  assert.strictEqual(bothConsume.data.twoFactorRequired, true);
  assert.deepStrictEqual(bothConsume.data.twoFactorMethods,
    { authenticator: true, email: false });
  assert.strictEqual(bothConsume.data.emailCodeSent, false);
  const bothCodesBefore = codeMailsTo('both@example.com').length;
  const emailInstead = await call('POST', '/api/auth/login/2fa/email', {
    cookie: bothConsume.cookie, body: {},
  });
  assert.strictEqual(emailInstead.status, 400);
  assert.strictEqual(emailInstead.data.code, 'authenticator_required');
  assert.strictEqual(codeMailsTo('both@example.com').length,
    bothCodesBefore, 'no email code issued for the challenge');
  const bothDone = await call('POST', '/api/auth/login/2fa', {
    cookie: bothConsume.cookie,
    body: { code: bothAuth.data.recoveryCodes[0] },
  });
  assert.strictEqual(bothDone.status, 200, JSON.stringify(bothDone.data));
  assert.strictEqual((await call('GET', '/api/auth/me',
    { cookie: bothDone.cookie })).status, 200);

  // Rate limit: repeated requests stay generic and send no more mail.
  for (let i = 0; i < 6; i++) {
    const r = await call('POST', '/api/auth/magic-link', {
      body: { email: 'nobody@example.com' },
    });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.data, unknown.data);
  }
  assert.strictEqual(mailsTo('nobody@example.com').length, 0);


  // UI wiring: login button, landing page, app-host page.
  const loginHtml = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
  assert.ok(loginHtml.includes('Email me a sign-in link'));
  assert.ok(loginHtml.includes('/api/auth/magic-link'));
  const magicHtml = fs.readFileSync(
    path.join(root, 'public/magic-login.html'), 'utf8');
  assert.ok(magicHtml.includes('/api/auth/magic-link/consume'));
  assert.ok(magicHtml.includes('/api/auth/login/2fa'));
  assert.ok(!magicHtml.includes('—'), 'no em dash on magic page');
  assert.ok(!loginHtml.includes('—'), 'no em dash on login page');
});
