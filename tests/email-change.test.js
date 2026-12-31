// Self-serve email change tests: pending until the new inbox
// confirms, password + second factor to request, work-email rule,
// uniqueness, cooldown, cancel, session revocation (current kept),
// notices to both inboxes, email two-factor moves with the
// address, team seat changes only its own login, Stripe customer
// email sync, and editable templates with log redaction.
// Run: node --test tests/email-change.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const totp = require('../lib/totp');
const auth = require('../lib/auth');
const emailLib = require('../lib/email');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
process.env.DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'nautilus-email-change-store-'));
delete process.env.DATABASE_URL;
const { FileStore } = require('../lib/store');

test('dashboard and confirm page expose self-serve change', () => {
  const dash = read('public/dashboard.html');
  for (const line of [
    'id="acc-change-email"',
    'Change email',
    'id="acc-new-email-input"',
    'id="acc-email-change-password"',
    'id="acc-email-change-code"',
    'id="acc-send-email-change"',
    'Send confirmation',
    'id="acc-cancel-email-change"',
    '"/api/account/email-change"',
    'Email change pending: confirm ',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  assert.ok(!dash.includes('To change your login email, contact'),
    'support note is gone');
  const confirm = read('public/confirm-email.html');
  assert.ok(confirm.includes('/api/account/email-change/confirm'));
  assert.ok(confirm.includes('Confirm your new email.'));
  assert.ok(!confirm.includes('—'), 'no em dash');
  const ids = emailLib.listEmailTemplates().map((t) => t.id);
  for (const id of ['emailChangeVerify', 'emailChangeRequested',
    'emailChangedNewVerified']) {
    assert.ok(ids.includes(id), id + ' in editor catalog');
  }
  assert.strictEqual(
    emailLib.catalogIdForTemplate('emailChangeVerify', {}),
    'emailChangeVerify');
  assert.strictEqual(
    emailLib.catalogIdForTemplate('emailChanged',
      { recipient: 'new', verified: true }),
    'emailChangedNewVerified');
});

test('file store: pending, duplicate, expiry, consume revokes', async () => {
  const store = new FileStore();
  const user = await store.createUser({
    email: 'old@example.com', passwordHash: 'x', name: 'Old',
    company: 'Co',
  });
  const other = await store.createUser({
    email: 'taken@example.com', passwordHash: 'x', name: 'Other',
    company: 'Co',
  });
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const dup = await store.createEmailChange(
    user.id, 'taken@example.com', auth.hashToken('t1'), future);
  assert.strictEqual(dup.duplicateEmail, true);
  const saved = await store.createEmailChange(
    user.id, 'new@example.com', auth.hashToken('t2'), future);
  assert.strictEqual(saved.email, 'old@example.com',
    'current email works until confirm');
  assert.strictEqual(saved.pendingEmail, 'new@example.com');
  const state = await store.getEmailChangeState(user.id);
  assert.ok(state.expiresAt && state.lastSentAt);
  // Another account cannot park the same pending address.
  const clash = await store.createEmailChange(
    other.id, 'new@example.com', auth.hashToken('t3'), future);
  assert.strictEqual(clash.duplicateEmail, true);
  // Sessions: keep the confirming one, revoke the rest.
  await store.createSession(auth.hashToken('keep'), user.id, future);
  await store.createSession(auth.hashToken('drop'), user.id, future);
  await store.createMagicLoginLink(
    user.id, auth.hashToken('magic'), future);
  const done = await store.consumeEmailChange(
    auth.hashToken('t2'), auth.hashToken('keep'));
  assert.strictEqual(done.user.email, 'new@example.com');
  assert.ok(done.user.emailVerified, 'confirm proves the inbox');
  assert.strictEqual(done.oldEmail, 'old@example.com');
  assert.ok(await store.getSessionUser(auth.hashToken('keep')));
  assert.strictEqual(
    await store.getSessionUser(auth.hashToken('drop')), null);
  assert.strictEqual(
    await store.consumeMagicLoginLink(auth.hashToken('magic')), null,
    'old magic link dies');
  assert.strictEqual(
    await store.consumeEmailChange(auth.hashToken('t2'), null), null,
    'single use');
  // Expired pendings do not consume and do not block others.
  await store.createEmailChange(
    user.id, 'later@example.com', auth.hashToken('t4'),
    new Date(Date.now() - 1000));
  assert.strictEqual(
    await store.consumeEmailChange(auth.hashToken('t4'), null), null);
  const reuse = await store.createEmailChange(
    other.id, 'later@example.com', auth.hashToken('t5'), future);
  assert.strictEqual(reuse.pendingEmail, 'later@example.com');
  // Suspension kills a live pending change.
  await store.setUserSuspended(other.id, true);
  assert.strictEqual(
    await store.consumeEmailChange(auth.hashToken('t5'), null), null);
});

test('stripe customer email update posts the new address', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'cus_123', email: 'new@example.com' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  process.env.STRIPE_SECRET_KEY = 'sk_test_email_change';
  process.env.STRIPE_API_BASE =
    'http://127.0.0.1:' + server.address().port;
  const stripe = require('../lib/stripe');
  const updated = await stripe.updateCustomerEmail(
    'cus_123', 'new@example.com');
  assert.strictEqual(updated.email, 'new@example.com');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].method, 'POST');
  assert.strictEqual(seen[0].url, '/v1/customers/cus_123');
  assert.ok(seen[0].body.includes('email=new%40example.com'));
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_API_BASE;
});

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'nautilus-email-change-'));
  const appPort = 34000 + Math.floor(Math.random() * 2000);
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
    try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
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
      cookie: setCookie.split(';')[0] || cookie,
    };
  };
  return { base, call };
}

// Enable the authenticator and keep the secret, so tests can mint
// fresh codes for email-change requests.
async function enableAuth(call, cookie) {
  const setup = await call('POST', '/api/account/2fa/setup', {
    cookie, body: { password: 'password123' },
  });
  assert.strictEqual(setup.status, 200, JSON.stringify(setup.data));
  const enable = await call('POST', '/api/account/2fa/enable', {
    cookie, body: { code: totp.totp(setup.data.secret) },
  });
  assert.strictEqual(enable.status, 200, JSON.stringify(enable.data));
  return {
    secret: setup.data.secret,
    recoveryCodes: enable.data.recoveryCodes || [],
  };
}

test('email change end to end', async (t) => {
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
    RESEND_API_KEY: 're_test_email_change',
    RESEND_API_BASE: 'http://127.0.0.1:' + resend.address().port,
  });
  const mailsTo = (email) => sent.filter((m) => m.to.includes(email));
  const confirmToken = (mail) => {
    const match = mail.text.match(/confirm-email\?token=([^\s]+)/);
    assert.ok(match, 'confirm link in mail to ' + mail.to);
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
  await enableAuth(call, admin.cookie);
  const owner = await signup('owner@example.com', 'Owner');
  const ownerAuth = await enableAuth(call, owner.cookie);
  await signup('taken@example.com', 'Taken');
  const code = () => totp.totp(ownerAuth.secret);

  // Validation gates.
  for (const [body, status, label] of [
    [{ newEmail: 'owner@gmail.com', password: 'password123', code: code() },
      400, 'personal email blocked'],
    [{ newEmail: 'owner@example.com', password: 'password123', code: code() },
      400, 'same email'],
    [{ newEmail: 'taken@example.com', password: 'password123', code: code() },
      409, 'duplicate'],
    [{ newEmail: 'new@example.com', password: 'wrong-password', code: code() },
      401, 'wrong password'],
    [{ newEmail: 'new@example.com', password: 'password123', code: '000000' },
      401, 'wrong code'],
    [{ newEmail: 'not-an-email', password: 'password123', code: code() },
      400, 'bad format'],
  ]) {
    const r = await call('POST', '/api/account/email-change', {
      cookie: owner.cookie, body,
    });
    assert.strictEqual(r.status, status, label + ': ' +
      JSON.stringify(r.data));
  }
  assert.strictEqual((await call('POST', '/api/account/email-change', {
    body: { newEmail: 'new@example.com' },
  })).status, 401, 'signed out');

  // Second session for the same account, to prove revocation.
  const login2 = await call('POST', '/api/auth/login', {
    body: { email: 'owner@example.com', password: 'password123' },
  });
  assert.strictEqual(login2.data.twoFactorRequired, true);
  const second = await call('POST', '/api/auth/login/2fa', {
    cookie: login2.cookie,
    body: { code: ownerAuth.recoveryCodes[0] },
  });
  assert.strictEqual(second.status, 200, JSON.stringify(second.data));

  // Request: pending, confirm mail to new, notice to old.
  sent.length = 0;
  const request = await call('POST', '/api/account/email-change', {
    cookie: owner.cookie,
    body: {
      newEmail: 'New@Example.com', password: 'password123',
      code: ownerAuth.recoveryCodes[1],
    },
  });
  assert.strictEqual(request.status, 200, JSON.stringify(request.data));
  assert.strictEqual(request.data.pendingEmail, 'new@example.com');
  assert.strictEqual(request.data.user.email, 'owner@example.com');
  assert.strictEqual(request.data.user.pendingEmail, 'new@example.com');
  const confirmMail = mailsTo('new@example.com')
    .find((m) => m.subject.includes('Confirm'));
  assert.ok(confirmMail, 'confirm mail to new inbox');
  const token = confirmToken(confirmMail);
  assert.ok(mailsTo('owner@example.com')
    .some((m) => m.subject.includes('requested')),
    'notice to old inbox');

  // Cooldown resend keeps the live link and sends nothing.
  const mailCount = sent.length;
  const resendReq = await call('POST', '/api/account/email-change', {
    cookie: owner.cookie,
    body: {
      newEmail: 'new@example.com', password: 'password123', code: '000000',
    },
  });
  assert.strictEqual(resendReq.status, 200);
  assert.strictEqual(resendReq.data.alreadySent, true);
  assert.strictEqual(sent.length, mailCount, 'no second mail in cooldown');

  // Confirm from the current session: flip, verified, notices,
  // other session revoked, current kept, replay dead.
  sent.length = 0;
  const confirm = await call('POST', '/api/account/email-change/confirm', {
    cookie: owner.cookie, body: { token },
  });
  assert.strictEqual(confirm.status, 200, JSON.stringify(confirm.data));
  assert.strictEqual(confirm.data.email, 'new@example.com');
  assert.strictEqual(confirm.data.emailVerified, true);
  assert.ok(mailsTo('owner@example.com')
    .some((m) => m.subject.includes('changed')), 'old notice');
  assert.ok(mailsTo('new@example.com')
    .some((m) => m.subject.includes('changed')), 'new notice');
  const me = await call('GET', '/api/auth/me', { cookie: owner.cookie });
  assert.strictEqual(me.status, 200, 'current session kept');
  assert.strictEqual(me.data.user.email, 'new@example.com');
  assert.strictEqual(me.data.user.pendingEmail, null);
  assert.strictEqual(
    (await call('GET', '/api/auth/me', { cookie: second.cookie })).status,
    401, 'other session revoked');
  assert.strictEqual((await call(
    'POST', '/api/account/email-change/confirm', { body: { token } },
  )).status, 400, 'replay dead');

  // Old email no longer logs in; new email does.
  const oldLogin = await call('POST', '/api/auth/login', {
    body: { email: 'owner@example.com', password: 'password123' },
  });
  assert.strictEqual(oldLogin.status, 401);
  const newLogin = await call('POST', '/api/auth/login', {
    body: { email: 'new@example.com', password: 'password123' },
  });
  assert.strictEqual(newLogin.data.twoFactorRequired, true);

  // Cancel kills a pending change.
  const again = await call('POST', '/api/account/email-change', {
    cookie: owner.cookie,
    body: {
      newEmail: 'third@example.com', password: 'password123',
      code: ownerAuth.recoveryCodes[2],
    },
  });
  assert.strictEqual(again.status, 200, JSON.stringify(again.data));
  const thirdMail = mailsTo('third@example.com')
    .find((m) => m.subject.includes('Confirm'));
  const thirdToken = confirmToken(thirdMail);
  const cancel = await call('DELETE', '/api/account/email-change', {
    cookie: owner.cookie, body: {},
  });
  assert.strictEqual(cancel.status, 200);
  assert.strictEqual(cancel.data.cancelled, true);
  assert.strictEqual(cancel.data.user.pendingEmail, null);
  assert.strictEqual((await call(
    'POST', '/api/account/email-change/confirm',
    { body: { token: thirdToken } },
  )).status, 400, 'cancelled link dead');

  // Admin log names the templates and never carries the token.
  const logs = await call('GET', '/api/admin/email', {
    cookie: admin.cookie,
  });
  assert.strictEqual(logs.status, 200);
  const logText = JSON.stringify(logs.data);
  assert.ok(!logText.includes(token), 'token not in email log');
  assert.ok(logText.includes('emailChangeVerify') ||
    logText.includes('emailChanged'), 'change sends logged');
});

test('team seat changes only its own login', async (t) => {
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
    RESEND_API_KEY: 're_test_email_change',
    RESEND_API_BASE: 'http://127.0.0.1:' + resend.address().port,
  });
  const admin = await call('POST', '/api/auth/signup', {
    body: {
      email: 'admin@example.com', password: 'password123',
      name: 'Admin', company: 'Nautilus',
    },
  });
  await enableAuth(call, admin.cookie);
  const created = await call('POST', '/api/admin/users', {
    cookie: admin.cookie,
    body: {
      email: 'boss@example.com', name: 'Boss', company: 'Co',
      plan: 'starter', password: 'password123',
    },
  });
  assert.strictEqual(created.status, 201, JSON.stringify(created.data));
  const bossLogin = await call('POST', '/api/auth/login', {
    body: { email: 'boss@example.com', password: 'password123' },
  });
  assert.strictEqual(bossLogin.status, 200);
  await enableAuth(call, bossLogin.cookie);
  const invite = await call('POST', '/api/team/invites', {
    cookie: bossLogin.cookie,
    body: { email: 'seat@example.com', role: 'member' },
  });
  assert.strictEqual(invite.status, 201, JSON.stringify(invite.data));
  const inviteToken = new URL(invite.data.inviteUrl).searchParams.get('token');
  const seat = await call('POST', '/api/team/accept', {
    body: { token: inviteToken, name: 'Seat', password: 'password123' },
  });
  assert.strictEqual(seat.status, 201, JSON.stringify(seat.data));
  const seatAuth = await enableAuth(call, seat.cookie);
  const request = await call('POST', '/api/account/email-change', {
    cookie: seat.cookie,
    body: {
      newEmail: 'seat-new@example.com', password: 'password123',
      code: seatAuth.recoveryCodes[0],
    },
  });
  assert.strictEqual(request.status, 200, JSON.stringify(request.data));
  const mail = sent.filter((m) => m.to.includes('seat-new@example.com'))
    .find((m) => m.subject.includes('Confirm'));
  const token = decodeURIComponent(
    mail.text.match(/confirm-email\?token=([^\s]+)/)[1]);
  const confirm = await call('POST', '/api/account/email-change/confirm', {
    cookie: seat.cookie, body: { token },
  });
  assert.strictEqual(confirm.status, 200, JSON.stringify(confirm.data));
  const seatMe = await call('GET', '/api/auth/me', { cookie: seat.cookie });
  assert.strictEqual(seatMe.data.user.email, 'seat-new@example.com');
  assert.strictEqual(seatMe.data.user.team.ownerEmail, 'boss@example.com',
    'owner login untouched');
  const bossMe = await call('GET', '/api/auth/me', {
    cookie: bossLogin.cookie,
  });
  assert.strictEqual(bossMe.data.user.email, 'boss@example.com');
});
