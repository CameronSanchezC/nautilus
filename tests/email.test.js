// Transactional email tests: config, templates, Resend mock, SMTP mock,
// and end-to-end flows (signup verify, forgot reset, admin email change,
// admin reset email, Stripe billing emails, unconfigured fallback).
// Run: node --test tests/email.test.js
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const emailLib = require('../lib/email');

const silentLogger = { log() {}, error() {} };

test('email config: Google SMTP defaults, Resend precedence, fallback', async () => {
  const none = emailLib.emailConfig({});
  assert.strictEqual(none.configured, false);
  assert.strictEqual(none.provider, 'none');

  const smtp = emailLib.emailConfig({
    SMTP_USER: 'support@nautiluscx.com',
    SMTP_PASS: 'app-password',
  });
  assert.strictEqual(smtp.provider, 'smtp');
  assert.strictEqual(smtp.smtp.host, 'smtp.gmail.com');
  assert.strictEqual(smtp.smtp.port, 587);
  assert.strictEqual(smtp.smtp.secure, false);
  assert.strictEqual(smtp.from, 'Nautilus <support@nautiluscx.com>');

  const both = emailLib.emailConfig({
    SMTP_USER: 'support@nautiluscx.com',
    SMTP_PASS: 'app-password',
    RESEND_API_KEY: 're_test',
  });
  assert.strictEqual(both.provider, 'resend', 'auto prefers Resend');
  assert.strictEqual(emailLib.emailConfig({
    EMAIL_PROVIDER: 'smtp',
    SMTP_USER: 'support@nautiluscx.com',
    SMTP_PASS: 'app-password',
    RESEND_API_KEY: 're_test',
  }).provider, 'smtp');
  assert.strictEqual(emailLib.emailConfig({
    EMAIL_PROVIDER: 'none',
    RESEND_API_KEY: 're_test',
  }).configured, false);
  assert.strictEqual(emailLib.emailConfig({
    SMTP_USER: 'support@nautiluscx.com',
  }).configured, false, 'SMTP without a password is not configured');

  const adminConfig = emailLib.adminEmailConfig({
    SMTP_USER: 'support@nautiluscx.com',
    SMTP_PASS: 'secret-app-password',
    RESEND_API_KEY: 're_secret_key',
  });
  assert.strictEqual(adminConfig.provider, 'resend');
  assert.strictEqual(adminConfig.smtp.host, 'smtp.gmail.com');
  assert.strictEqual(adminConfig.smtp.userConfigured, true);
  assert.strictEqual(adminConfig.smtp.passwordConfigured, true);
  assert.strictEqual(adminConfig.resend.apiKeyConfigured, true);
  assert.ok(!JSON.stringify(adminConfig).includes('secret-app-password'));
  assert.ok(!JSON.stringify(adminConfig).includes('re_secret_key'));

  // Unconfigured send is a logged skip, never a throw.
  const logs = [];
  const service = emailLib.createEmailService({
    env: {},
    logger: { log: (...a) => logs.push(a.join(' ')), error() {} },
  });
  const skipped = await service.send({
    template: 'welcome',
    to: 'user@example.com',
    subject: 'Welcome',
    text: 'Hello',
    html: '<p>Hello</p>',
  });
  assert.strictEqual(skipped.ok, false);
  assert.strictEqual(skipped.skipped, true);
  assert.match(logs.join('\n'), /email skipped \(not configured\): welcome/);
});

test('email templates: all flows, escaped, no em dashes', () => {
  const appUrl = 'https://nautiluscx.com';
  const made = [
    emailLib.welcomeEmail({
      name: '<Cam>', appUrl, verifyUrl: appUrl + '/verify-email?token=x',
    }),
    emailLib.verifyEmail({ name: 'Cam', verifyUrl: appUrl + '/verify-email?token=x' }),
    emailLib.passwordResetEmail({ name: 'Cam', resetUrl: appUrl + '/reset-password?token=x' }),
    emailLib.emailChangedEmail({
      name: 'Cam', oldEmail: 'old@example.com', newEmail: 'new@example.com',
      appUrl, verifyUrl: appUrl + '/verify-email?token=x', recipient: 'new',
    }),
    emailLib.emailChangedEmail({
      name: 'Cam', oldEmail: 'old@example.com', newEmail: 'new@example.com',
      appUrl, recipient: 'old',
    }),
    emailLib.billingEmail({
      name: 'Cam', kind: 'subscription_active', planName: 'Starter', appUrl,
    }),
    emailLib.billingEmail({
      name: 'Cam', kind: 'payment_failed', planName: 'Starter',
      amountCents: 4900, currency: 'usd', appUrl,
      invoiceUrl: 'https://invoice.example.com/1',
    }),
    emailLib.billingEmail({
      name: 'Cam', kind: 'subscription_canceled', planName: 'Starter', appUrl,
    }),
    emailLib.demoResultEmail({
      verdict: 'likely_ai_edited', riskScore: 90,
      summary: 'The seal text is garbled.',
      evidenceSignals: ['<script>alert(1)</script>', 'Powder coats unnaturally.'],
      claimContext: 'Customer says it arrived leaking.',
      recommendedNextStep: 'Ask for another photo.',
      appUrl,
    }),
  ];
  for (const mail of made) {
    assert.ok(mail.subject, 'subject');
    assert.ok(mail.text.includes('Nautilus'), mail.subject);
    assert.ok(mail.html.includes('Nautilus'), mail.subject);
    assert.ok(!mail.subject.includes('—'), mail.subject);
    assert.ok(!mail.text.includes('—'), mail.subject);
    assert.ok(!mail.html.includes('—'), mail.subject);
  }
  assert.ok(made[0].html.includes('&lt;Cam&gt;'), 'name is escaped in HTML');
  assert.ok(!made[0].html.includes('<Cam>'), 'no raw name in HTML');
  assert.match(made[6].text, /\$49\.00/);
  const demo = made.at(-1);
  assert.match(demo.subject, /Likely AI-edited/);
  assert.match(demo.text, /Risk score: 90 \/ 100/);
  assert.match(demo.text, /Start free with 20 scans a month/);
  assert.match(demo.text, /Evidence, not proof. Your team makes the final call/i);
  assert.ok(demo.html.includes('&lt;script&gt;'), 'evidence is escaped');
  assert.ok(!demo.html.includes('<script>alert'), 'no raw evidence HTML');
  assert.ok(!demo.text.includes('Powder coats unnaturally'),
    'only the top evidence mails');
  assert.ok(!demo.text.includes('arrived leaking'), 'claim is not repeated');
  assert.ok(!demo.text.includes('seal text is garbled'),
    'summary is not repeated');

  // A raw stamp dump from the checker mails as one plain line: no
  // model name, no generated timestamp, no extra evidence bullets.
  const stamped = emailLib.demoResultEmail({
    verdict: 'likely_ai_edited', riskScore: 90,
    summary: 'Likely AI-edited. AI stamp found in this file: OpenAI ' +
      'content credentials say OpenAI tools processed it. ' +
      'Model: ChatGPT / gpt-image. Generated: 2026-12-30T06:27:12.945963Z.',
    evidenceSignals: [
      'Visible damage on the box consistent with physical handling.',
      'AI stamp found in this file: OpenAI content credentials say ' +
        'OpenAI tools processed it. Model: ChatGPT / gpt-image. ' +
        'Generated: 2026-12-30T06:27:12.945963Z.',
      'No garbled or reversed text present.',
      'Lighting and shadows appear natural.',
    ],
    claimContext: 'Customer says the box arrived crushed.',
    recommendedNextStep:
      'Ask the customer for another photo of the item and packaging before deciding.',
    appUrl,
  });
  for (const body of [stamped.text, stamped.html]) {
    assert.match(body, /Likely AI-edited/);
    assert.match(body, /90 \/ 100/);
    assert.match(body, /another photo of the item and packaging/);
    assert.match(body,
      /Verified AI edit marker found in this photo\./);
    assert.ok(!body.includes('OpenAI'), 'no vendor name');
    assert.ok(!body.includes('gpt-image'), 'no model dump');
    assert.ok(!body.includes('ChatGPT'), 'no model dump');
    assert.ok(!body.includes('2026-12-30T'), 'no timestamp dump');
    assert.ok(!body.includes('content credentials'), 'no credential jargon');
    assert.ok(!body.includes('Visible damage'), 'only top evidence');
    assert.ok(!body.includes('No garbled'), 'only top evidence');
    assert.ok(!body.includes('Lighting and shadows'), 'only top evidence');
    assert.ok(!body.includes('arrived crushed'), 'claim is not repeated');
  }

  const catalog = emailLib.listEmailTemplates();
  assert.deepStrictEqual(catalog.map((t) => t.id), [
    'welcomeSignup', 'welcomeAdminCreated', 'verify', 'passwordReset',
    'signInLink', 'emailChangedNew', 'emailChangedOld',
    'emailChangedNewVerified', 'emailChangeVerify',
    'emailChangeRequested', 'demoResult',
    'usageAlert80', 'usageAlert100', 'usageAlertAdmin80',
    'usageAlertAdmin100', 'failureAlert', 'failureAlertAdmin', 'signupAlertAdmin', 'subscriptionAlertAdmin', 'teamInvite',
    'twoFactorCodeLogin', 'twoFactorCodeSetup', 'twoFactorCodeChange',
    'securityNoticeAuthenticatorEnabled', 'securityNoticeEmailEnabled',
    'securityNoticeAuthenticatorDisabled', 'securityNoticeEmailDisabled',
    'securityNoticeReset', 'scalePaymentLink',
    'billingActive', 'billingUpdated', 'billingCanceled',
    'billingPaymentFailed', 'billingPaymentSucceeded',
  ]);
  for (const entry of catalog) {
    const preview = emailLib.previewEmailTemplate(entry.id, appUrl);
    assert.strictEqual(preview.id, entry.id);
    assert.ok(preview.subject && preview.text && preview.html, entry.id);
    assert.ok(!preview.subject.includes('—'), entry.id);
    assert.ok(!preview.text.includes('—'), entry.id);
    assert.ok(!preview.html.includes('—'), entry.id);
    // White/black/cream scheme: pure white page, cream card, black
    // text and buttons, white detail box inside the cream card.
    assert.ok(preview.html.includes(
      '<body style="margin:0;background:#ffffff;'), entry.id + ' white page');
    assert.ok(preview.html.includes(
      'background:#f4efe6;border:1px solid #E6DFD0;border-radius:24px'),
      entry.id + ' cream card');
    assert.ok(preview.html.includes('color:#161616'), entry.id + ' black text');
    for (const legacy of ['#08131a', '#33454b', '#5a6a6e', '#f4f5f3', '#dfe6e1']) {
      assert.ok(!preview.html.includes(legacy),
        entry.id + ' no legacy color ' + legacy);
    }
    if (preview.html.includes('display:inline-block;background:')) {
      assert.ok(preview.html.includes(
        'display:inline-block;background:#161616;color:#f4efe6;'),
        entry.id + ' black button with cream text');
      assert.ok(preview.html.includes('border-radius:12px'),
        entry.id + ' button radius');
    }
  }
  const detailed = emailLib.demoResultEmail({
    verdict: 'likely_ai_edited', riskScore: 90, appUrl,
  });
  assert.ok(detailed.html.includes(
    'background:#ffffff;border:1px solid #E6DFD0;border-radius:18px'),
    'detail box is white inside the cream card');
  assert.strictEqual(emailLib.previewEmailTemplate('nope', appUrl), null);
});

test('resend provider sends through the API shape', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'email_123' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const service = emailLib.createEmailService({
    env: {
      RESEND_API_KEY: 're_test_key',
      RESEND_API_BASE: 'http://127.0.0.1:' + server.address().port,
      EMAIL_FROM: 'Nautilus <support@nautiluscx.com>',
    },
    logger: silentLogger,
  });
  const result = await service.send({
    template: 'verify',
    to: 'user@example.com',
    ...emailLib.verifyEmail({ name: 'Cam', verifyUrl: 'https://nautiluscx.com/verify-email?token=x' }),
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.provider, 'resend');
  assert.strictEqual(result.id, 'email_123');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, '/emails');
  assert.strictEqual(seen[0].auth, 'Bearer re_test_key');
  assert.deepStrictEqual(seen[0].body.to, ['user@example.com']);
  assert.strictEqual(seen[0].body.reply_to, 'support@nautiluscx.com');
  assert.match(seen[0].body.subject, /Verify/);
});

// Minimal SMTP capture server: greeting, EHLO, AUTH, MAIL/RCPT/DATA.
function startSmtpCapture() {
  const messages = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let inData = false;
    let authStage = 0;
    const current = { mailFrom: '', rcptTo: '', data: '', auth: '' };
    socket.write('220 localhost ESMTP ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          messages.push({ ...current });
          socket.write('250 OK queued\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) return;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const upper = line.toUpperCase();
        if (authStage === 1) {
          current.authUser = Buffer.from(line, 'base64').toString();
          authStage = 2;
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (authStage === 2) {
          authStage = 0;
          socket.write('235 Authentication successful\r\n');
        } else if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          current.auth = 'plain';
          current.authPlain = Buffer.from(
            line.slice('AUTH PLAIN '.length), 'base64').toString('utf8');
          socket.write('235 Authentication successful\r\n');
        } else if (upper.startsWith('AUTH LOGIN')) {
          current.auth = 'login';
          authStage = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.mailFrom = line;
          socket.write('250 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          current.rcptTo = line;
          socket.write('250 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      messages,
      port: server.address().port,
    }));
  });
}

function decodedMail(message) {
  const parts = [];
  for (const segment of String(message.data).split(/\r\n\r\n/)) {
    const clean = segment.replace(/^--.*$/gm, '').trim();
    if (/^[A-Za-z0-9+/=\r\n]+$/.test(clean) && clean.length > 40) {
      try { parts.push(Buffer.from(clean.replace(/\s/g, ''), 'base64').toString('utf8')); }
      catch { /* not base64 */ }
    }
  }
  return message.data + '\n' + parts.join('\n');
}

function tokenFromMail(message, page) {
  const match = decodedMail(message).match(
    new RegExp(page + '\\?token=([A-Za-z0-9_-]+)'));
  assert.ok(match, 'token link for ' + page + ' in mail to ' + message.rcptTo);
  return match[1];
}

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-email-'));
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
      APP_URL: 'http://127.0.0.1:' + appPort,
      EMAIL_PROVIDER: 'auto',
      RESEND_API_KEY: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_email',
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
  const call = async (method, apiPath, { cookie, body, raw, headers } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(headers || {}),
      },
      body: raw !== undefined ? raw
        : (body === undefined ? undefined : JSON.stringify(body)),
    });
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  return { base, call };
}

test('email flows end to end over mock SMTP', async (t) => {
  const smtp = await startSmtpCapture();
  t.after(() => smtp.server.close());
  const { call } = await spawnApp(t, {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_SECURE: 'false',
    SMTP_STARTTLS: 'false',
    SMTP_USER: 'support@nautiluscx.com',
    SMTP_PASS: 'test-app-password',
    EMAIL_FROM: 'Nautilus <support@nautiluscx.com>',
  });
  const mailsTo = (email) => smtp.messages.filter(
    (m) => m.rcptTo.toLowerCase().includes(email));

  const health = await call('GET', '/api/health');
  assert.strictEqual(health.data.emailConfigured, true);
  assert.strictEqual(health.data.emailProvider, 'smtp');

  const signup = async (email, name) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name, company: 'Co' },
    });
    assert.strictEqual(r.status, 201, email);
    await enableAuthenticator(call, r.cookie, email);
    return r;
  };
  const admin = await signup('admin@example.com', 'Admin');
  const user = await signup('user@example.com', 'Cam User');
  const userId = user.data.user.id;
  assert.strictEqual(user.data.user.emailVerified, false);
  assert.strictEqual(user.data.emailVerification.sent, true);

  // Welcome email carries the verification link. (The two-factor
  // security notice from setup lands after it.)
  const welcome = mailsTo('user@example.com')[0];
  assert.ok(welcome, 'welcome mail captured');
  assert.match(welcome.data, /Subject: Welcome to Nautilus/);
  assert.match(decodedMail(welcome), /Verify your email/);
  const firstToken = tokenFromMail(welcome, '/verify-email');

  // Resend issues a fresh link and kills the first one.
  const resend = await call('POST', '/api/auth/resend-verification', {
    cookie: user.cookie, body: {},
  });
  assert.strictEqual(resend.data.sent, true);
  const verifyMail = mailsTo('user@example.com').at(-1);
  assert.match(verifyMail.data, /Subject: Verify your Nautilus email/);
  const verifyToken = tokenFromMail(verifyMail, '/verify-email');
  assert.notStrictEqual(verifyToken, firstToken);
  assert.strictEqual((await call('POST', '/api/auth/verify-email', {
    body: { token: firstToken },
  })).status, 400, 'old verification token is dead');
  const verified = await call('POST', '/api/auth/verify-email', {
    body: { token: verifyToken },
  });
  assert.strictEqual(verified.status, 200);
  assert.strictEqual(verified.data.emailVerified, true);
  const me = await call('GET', '/api/auth/me', { cookie: user.cookie });
  assert.strictEqual(me.data.user.emailVerified, true);
  const mailCount = smtp.messages.length;
  const resendAgain = await call('POST', '/api/auth/resend-verification', {
    cookie: user.cookie, body: {},
  });
  assert.strictEqual(resendAgain.data.alreadyVerified, true);
  assert.strictEqual(smtp.messages.length, mailCount, 'no mail once verified');

  // Forgot password: unknown email gets the same generic answer, no mail.
  const unknown = await call('POST', '/api/auth/forgot-password', {
    body: { email: 'nobody@example.com' },
  });
  assert.strictEqual(unknown.status, 200);
  assert.strictEqual(mailsTo('nobody@example.com').length, 0);
  const forgot = await call('POST', '/api/auth/forgot-password', {
    body: { email: 'user@example.com' },
  });
  assert.strictEqual(forgot.status, 200);
  assert.strictEqual(forgot.data.message, unknown.data.message);
  const resetMail = mailsTo('user@example.com').at(-1);
  assert.match(resetMail.data, /Subject: Reset your Nautilus password/);
  const resetToken = tokenFromMail(resetMail, '/reset-password');
  const reset = await call('POST', '/api/auth/reset-password', {
    body: { token: resetToken, newPassword: 'newpassword456' },
  });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual((await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'newpassword456' },
  })).status, 200);

  // Admin email change notifies both inboxes and requires re-verify.
  const changed = await call('POST', '/api/admin/users/' + userId + '/profile', {
    cookie: admin.cookie, body: { email: 'new.user@example.com' },
  });
  assert.strictEqual(changed.status, 200);
  assert.strictEqual(changed.data.emailChange.sentToOldEmail, true);
  assert.strictEqual(changed.data.emailChange.sentToNewEmail, true);
  assert.strictEqual(changed.data.user.emailVerified, false);
  const oldNotice = mailsTo('user@example.com').at(-1);
  const newNotice = mailsTo('new.user@example.com').at(-1);
  assert.match(oldNotice.data, /Subject: Your Nautilus email changed/);
  assert.match(newNotice.data, /Subject: Your Nautilus email changed/);
  const reverify = await call('POST', '/api/auth/verify-email', {
    body: { token: tokenFromMail(newNotice, '/verify-email') },
  });
  assert.strictEqual(reverify.status, 200);

  // Admin password reset emails the link and still returns it.
  const adminReset = await call(
    'POST', '/api/admin/users/' + userId + '/password-reset', {
      cookie: admin.cookie, body: {},
    });
  assert.strictEqual(adminReset.status, 200);
  assert.strictEqual(adminReset.data.emailSent, true);
  assert.ok(adminReset.data.resetUrl.includes('/reset-password?token='));
  const adminResetMail = mailsTo('new.user@example.com').at(-1);
  assert.match(adminResetMail.data, /Subject: Reset your Nautilus password/);

  // Admin-created customer gets a welcome email.
  const created = await call('POST', '/api/admin/users', {
    cookie: admin.cookie,
    body: { name: 'Made User', email: 'made@example.com', company: 'Made Co', plan: 'free' },
  });
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.data.emailVerification.sent, true);
  assert.match(mailsTo('made@example.com').at(-1).data, /Subject: Welcome to Nautilus/);

  // Stripe billing emails: checkout active, deduped subscription
  // created, payment failed, payment succeeded, canceled.
  const webhook = async (type, object) => {
    const payload = JSON.stringify({ id: 'evt_' + Math.random(), type, data: { object } });
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', 'whsec_test_email')
      .update(ts + '.' + payload).digest('hex');
    return call('POST', '/api/stripe/webhook', {
      raw: payload,
      headers: { 'stripe-signature': 't=' + ts + ',v1=' + sig },
    });
  };
  const checkout = await webhook('checkout.session.completed', {
    id: 'cs_123',
    client_reference_id: String(userId),
    customer: 'cus_123',
    subscription: 'sub_123',
    amount_total: 4900,
    currency: 'usd',
    metadata: { user_id: String(userId), plan: 'starter' },
  });
  assert.strictEqual(checkout.status, 200);
  let billing = mailsTo('new.user@example.com')
    .filter((m) => /plan is active/.test(m.data));
  assert.strictEqual(billing.length, 1, 'one activation email');

  const subCreated = await webhook('customer.subscription.created', {
    id: 'sub_123',
    customer: 'cus_123',
    status: 'active',
    current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
    metadata: { user_id: String(userId), plan: 'starter' },
    items: { data: [{ price: { id: 'price_x' } }] },
  });
  assert.strictEqual(subCreated.status, 200);
  billing = mailsTo('new.user@example.com')
    .filter((m) => /plan is active/.test(m.data));
  assert.strictEqual(billing.length, 1, 'subscription created does not duplicate');

  assert.strictEqual((await webhook('invoice.payment_failed', {
    id: 'in_1', customer: 'cus_123', amount_due: 4900, currency: 'usd',
    hosted_invoice_url: 'https://invoice.example.com/1',
  })).status, 200);
  assert.match(mailsTo('new.user@example.com').at(-1).data,
    /Subject: Your Nautilus payment did not go through/);

  assert.strictEqual((await webhook('invoice.payment_succeeded', {
    id: 'in_2', customer: 'cus_123', amount_paid: 4900, currency: 'usd',
    hosted_invoice_url: 'https://invoice.example.com/2',
  })).status, 200);
  assert.match(mailsTo('new.user@example.com').at(-1).data,
    /Subject: Your Nautilus payment went through/);

  assert.strictEqual((await webhook('customer.subscription.deleted', {
    id: 'sub_123', customer: 'cus_123', status: 'canceled',
    metadata: { user_id: String(userId), plan: 'starter' },
    items: { data: [{ price: { id: 'price_x' } }] },
  })).status, 200);
  assert.match(mailsTo('new.user@example.com').at(-1).data,
    /Subject: Your Nautilus subscription was canceled/);

  // Admin Email: config status, catalog, logs, preview, test send.
  // The password reset above killed the original user session, so
  // log back in with the new email and password for non-admin checks.
  const userLoginChallenge = await call('POST', '/api/auth/login', {
    body: { email: 'new.user@example.com', password: 'newpassword456' },
  });
  assert.strictEqual(userLoginChallenge.status, 200);
  assert.strictEqual(userLoginChallenge.data.twoFactorRequired, true);
  const userLogin = await completeLogin(call, userLoginChallenge,
    'user@example.com');
  assert.strictEqual((await call('GET', '/api/admin/email')).status, 401);
  assert.strictEqual((await call('GET', '/api/admin/email', {
    cookie: userLogin.cookie,
  })).status, 403);
  const emailAdmin = await call('GET', '/api/admin/email?limit=100', {
    cookie: admin.cookie,
  });
  assert.strictEqual(emailAdmin.status, 200);
  assert.strictEqual(emailAdmin.data.config.configured, true);
  assert.strictEqual(emailAdmin.data.config.provider, 'smtp');
  assert.strictEqual(emailAdmin.data.config.smtp.host, '127.0.0.1');
  assert.strictEqual(emailAdmin.data.config.smtp.passwordConfigured, true);
  assert.ok(!JSON.stringify(emailAdmin.data.config)
    .includes('test-app-password'), 'config never returns the SMTP password');
  assert.ok(emailAdmin.data.templates.some((t) => t.id === 'demoResult'));
  assert.ok(emailAdmin.data.stats.sent >= 10);
  const loggedTemplates = new Set(
    emailAdmin.data.logs.map((log) => log.template));
  for (const template of [
    'welcome', 'verify', 'passwordReset', 'emailChanged', 'billing',
  ]) assert.ok(loggedTemplates.has(template), 'logged ' + template);
  assert.ok(emailAdmin.data.logs.every((log) =>
    log.status === 'sent' && log.recipient && log.subject));
  const logsJson = JSON.stringify(emailAdmin.data.logs);
  assert.ok(!logsJson.includes(resetToken), 'logs never store reset tokens');
  assert.ok(!logsJson.includes(verifyToken), 'logs never store verify tokens');
  assert.ok(!logsJson.includes('test-app-password'));

  const preview = await call(
    'GET', '/api/admin/email/templates/demoResult/preview', {
      cookie: admin.cookie,
    });
  assert.strictEqual(preview.status, 200);
  assert.match(preview.data.preview.subject, /demo result/i);
  assert.match(preview.data.preview.html, /Start free/);
  assert.strictEqual((await call(
    'GET', '/api/admin/email/templates/nope/preview', {
      cookie: admin.cookie,
    })).status, 404);
  assert.strictEqual((await call('POST', '/api/admin/email/test', {
    cookie: userLogin.cookie, body: { template: 'demoResult' },
  })).status, 403);
  assert.strictEqual((await call('POST', '/api/admin/email/test', {
    cookie: admin.cookie, body: { template: 'nope' },
  })).status, 400);
  assert.strictEqual((await call('POST', '/api/admin/email/test', {
    cookie: admin.cookie,
    body: { template: 'demoResult', to: 'not-an-email' },
  })).status, 400);
  const testSend = await call('POST', '/api/admin/email/test', {
    cookie: admin.cookie, body: { template: 'demoResult' },
  });
  assert.strictEqual(testSend.status, 200);
  assert.strictEqual(testSend.data.sent, true);
  assert.strictEqual(testSend.data.to, 'admin@example.com');
  assert.match(mailsTo('admin@example.com').at(-1).data,
    /Subject: \[Test\] Your Nautilus demo result/);
  const afterTest = await call('GET', '/api/admin/email?limit=5', {
    cookie: admin.cookie,
  });
  assert.strictEqual(afterTest.data.logs[0].template, 'demoResult');
  assert.strictEqual(afterTest.data.logs[0].recipient, 'admin@example.com');
  assert.match(afterTest.data.logs[0].subject, /^\[Test\]/);
});

test('demo verdict email is queued once per recipient cap', async (t) => {
  const smtp = await startSmtpCapture();
  t.after(() => smtp.server.close());
  const mockOpenAi = http.createServer(async (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('content_provenance_checks')) {
        return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
      }
      const isAudit = body.includes('text-audit pass');
      const verdict = {
        verdict: 'likely_ai_edited', riskScore: 90,
        summary: 'The seal text is garbled.',
        textFindings: [], claimRegion: '',
        evidenceSignals: ['Garbled seal text.'],
        areasToZoom: [],
        recommendedNextStep: 'Ask for another photo.',
        customerReply: 'Thanks for the photo.',
      };
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(
          isAudit ? { findings: [] } : verdict) } }],
      }));
    });
  });
  await new Promise((r) => mockOpenAi.listen(0, '127.0.0.1', r));
  t.after(() => mockOpenAi.close());

  const { call } = await spawnApp(t, {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_SECURE: 'false',
    SMTP_STARTTLS: 'false',
    SMTP_USER: 'support@nautiluscx.com',
    SMTP_PASS: 'test-app-password',
    EMAIL_FROM: 'Nautilus <support@nautiluscx.com>',
    OPENAI_API_KEY: 'test-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:' + mockOpenAi.address().port + '/v1',
    DEMO_EMAIL_DAILY_LIMIT: '1',
  });
  const jpeg = fs.readFileSync(
    path.join(root, 'hero-options', 'A-dark-courier.jpg'));
  const imageBase64 = jpeg.toString('base64');
  const demoMails = () => smtp.messages.filter((m) =>
    m.rcptTo.toLowerCase().includes('demo@example.com') &&
    /Subject: Your Nautilus demo result/.test(m.data));
  const waitFor = async (fn) => {
    for (let i = 0; i < 50; i++) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  assert.strictEqual((await call('POST', '/api/unlock', {
    body: { email: 'demo@example.com' },
  })).status, 200);
  const first = await call('POST', '/api/analyze', {
    body: {
      email: 'demo@example.com', imageBase64, mimeType: 'image/jpeg',
      claimContext: 'Customer says it arrived leaking.',
    },
  });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.data.result.verdict, 'likely_ai_edited');
  assert.strictEqual(first.data.demoEmail.queued, true);
  assert.strictEqual(first.data.demoEmail.rateLimited, false);
  assert.ok(await waitFor(() => demoMails().length === 1),
    'demo verdict email captured');
  assert.match(decodedMail(demoMails()[0]),
    /Risk score<\/span><strong[^>]*>90 \/ 100/);
  assert.match(decodedMail(demoMails()[0]),
    /Start free with 20 scans a month/);

  // Second demo check still works, but the recipient email cap is 1
  // in this test, so no second verdict email is sent.
  const second = await call('POST', '/api/analyze', {
    body: { email: 'demo@example.com', imageBase64, mimeType: 'image/jpeg' },
  });
  assert.strictEqual(second.status, 200);
  assert.strictEqual(second.data.demoEmail.queued, false);
  assert.strictEqual(second.data.demoEmail.rateLimited, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(demoMails().length, 1);

  // Logged-in dashboard checks do not get a demo verdict email.
  const owner = await call('POST', '/api/auth/signup', {
    body: {
      email: 'owner@example.com', password: 'password123',
      name: 'Owner', company: 'Store',
    },
  });
  assert.strictEqual(owner.status, 201);
  await enableAuthenticator(call, owner.cookie, 'owner@example.com');
  const dash = await call('POST', '/api/analyze', {
    cookie: owner.cookie,
    body: { imageBase64, mimeType: 'image/jpeg' },
  });
  assert.strictEqual(dash.status, 200);
  assert.strictEqual(dash.data.demoEmail, undefined);
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(smtp.messages.filter((m) =>
    m.rcptTo.toLowerCase().includes('owner@example.com') &&
    /demo result/.test(m.data)).length, 0);

  // Admin logs show the sent demo email and the rate-limited skip.
  const admin = await call('POST', '/api/auth/signup', {
    body: {
      email: 'admin@example.com', password: 'password123',
      name: 'Admin', company: 'Nautilus',
    },
  });
  await enableAuthenticator(call, admin.cookie, 'admin@example.com');
  const logs = await call('GET', '/api/admin/email?limit=20', {
    cookie: admin.cookie,
  });
  const demoLogs = logs.data.logs.filter((log) =>
    log.template === 'demoResult' && log.recipient === 'demo@example.com');
  assert.deepStrictEqual(demoLogs.map((log) => log.status).sort(),
    ['sent', 'skipped']);
});

test('smtp connect failures and app password spacing are handled', async (t) => {
  // Google displays app passwords spaced in groups of four; the
  // spaced paste must normalize to the real 16 character password.
  assert.strictEqual(
    emailLib.normalizeSmtpPass('abcd efgh ijkl mnop'), 'abcdefghijklmnop');
  assert.strictEqual(
    emailLib.normalizeSmtpPass('  abcd efgh ijkl mnop  '), 'abcdefghijklmnop');
  assert.strictEqual(
    emailLib.emailConfig({
      SMTP_USER: 'support@nautiluscx.com',
      SMTP_PASS: 'abcd efgh ijkl mnop',
    }).smtp.pass,
    'abcdefghijklmnop');
  // A non-Google password that legitimately contains spaces is kept.
  assert.strictEqual(
    emailLib.normalizeSmtpPass('my real password'), 'my real password');

  // AggregateError (Happy Eyeballs connect failure) has an empty
  // message; describeError must surface the underlying causes.
  const aggregate = new AggregateError([
    Object.assign(new Error('connect ENETUNREACH 2607:f8b0::1:587'),
      { code: 'ENETUNREACH' }),
    Object.assign(new Error('connect ETIMEDOUT 142.250.0.1:587'),
      { code: 'ETIMEDOUT' }),
  ]);
  const described = emailLib.describeError(aggregate);
  assert.match(described, /ENETUNREACH/);
  assert.match(described, /ETIMEDOUT/);
  assert.ok(!/^AggregateError$/.test(described));

  // Spaced app password reaches AUTH PLAIN without spaces.
  const smtp = await startSmtpCapture();
  t.after(() => smtp.server.close());
  const service = emailLib.createEmailService({
    env: {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      SMTP_SECURE: 'false',
      SMTP_STARTTLS: 'false',
      SMTP_USER: 'support@nautiluscx.com',
      SMTP_PASS: 'abcd efgh ijkl mnop',
    },
    logger: silentLogger,
  });
  const sent = await service.send({
    template: 'welcome', to: 'user@example.com',
    subject: 'Welcome', text: 'Hello', html: '<p>Hello</p>',
  });
  assert.strictEqual(sent.ok, true);
  assert.strictEqual(smtp.messages.length, 1);
  assert.strictEqual(
    smtp.messages[0].authPlain,
    '\0support@nautiluscx.com\0abcdefghijklmnop');

  // A refused IPv4 connect reports host, port, and cause, never a
  // bare AggregateError.
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  const failing = emailLib.createEmailService({
    env: {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(deadPort),
      SMTP_SECURE: 'false',
      SMTP_STARTTLS: 'false',
      SMTP_USER: 'support@nautiluscx.com',
      SMTP_PASS: 'abcdefghijklmnop',
      EMAIL_TIMEOUT_MS: '2000',
    },
    logger: silentLogger,
  });
  const failed = await failing.send({
    template: 'welcome', to: 'user@example.com',
    subject: 'Welcome', text: 'Hello', html: '<p>Hello</p>',
  });
  assert.strictEqual(failed.ok, false);
  assert.match(failed.error,
    new RegExp('SMTP connection to 127\\.0\\.0\\.1:' + deadPort + ' failed:'));
  assert.match(failed.error, /ECONNREFUSED/);
  assert.ok(!failed.error.includes('AggregateError'));
});

test('unconfigured email never breaks account flows', async (t) => {
  const { call } = await spawnApp(t, {});
  const health = await call('GET', '/api/health');
  assert.strictEqual(health.data.emailConfigured, false);
  assert.strictEqual(health.data.emailProvider, 'none');

  const admin = await call('POST', '/api/auth/signup', {
    body: {
      email: 'admin@example.com', password: 'password123',
      name: 'Admin', company: 'Nautilus',
    },
  });
  assert.strictEqual(admin.status, 201);
  await enableAuthenticator(call, admin.cookie, 'admin@example.com');
  assert.strictEqual(admin.data.emailVerification.sent, false);
  assert.strictEqual(admin.data.emailVerification.configured, false);

  const forgot = await call('POST', '/api/auth/forgot-password', {
    body: { email: 'admin@example.com' },
  });
  assert.strictEqual(forgot.status, 200);

  const adminReset = await call(
    'POST', '/api/admin/users/' + admin.data.user.id + '/password-reset', {
      cookie: admin.cookie, body: {},
    });
  assert.strictEqual(adminReset.status, 200);
  assert.strictEqual(adminReset.data.emailSent, false);
  assert.strictEqual(adminReset.data.emailConfigured, false);
  assert.ok(adminReset.data.resetUrl.includes('/reset-password?token='),
    'manual fallback link still returned');

  // Static wiring for the new pages and links.
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  assert.ok(read('public/login.html').includes('/forgot-password'));
  assert.ok(read('public/forgot-password.html').includes('/api/auth/forgot-password'));
  assert.ok(read('public/verify-email.html').includes('/api/auth/verify-email'));
  assert.ok(read('public/dashboard.html').includes('acc-resend-verification'));
  assert.ok(read('server.js').includes("'/forgot-password': 'forgot-password.html'"));
  assert.ok(read('server.js').includes("'/verify-email': 'verify-email.html'"));
  const adminHtml = read('public/admin.html');
  assert.ok(adminHtml.includes('data-nav="email"'));
  assert.ok(adminHtml.includes('data-section="email"'));
  assert.ok(adminHtml.includes('id="email-config"'));
  assert.ok(adminHtml.includes('id="email-templates"'));
  assert.ok(adminHtml.includes('id="email-preview-frame"'));
  assert.ok(adminHtml.includes('id="email-test-send"'));
  assert.ok(adminHtml.includes('id="email-logs"'));
  assert.ok(adminHtml.includes('/api/admin/email/test'));
  assert.ok(adminHtml.includes('profile-row field'));
  assert.ok(adminHtml.includes('profile-actions'));
  for (const file of [
    'lib/email.js', 'server.js', 'lib/store.js', 'README.md',
    'public/forgot-password.html', 'public/verify-email.html',
    'public/admin.html',
  ]) assert.ok(!read(file).includes('—'), file + ': no em dash');
});
