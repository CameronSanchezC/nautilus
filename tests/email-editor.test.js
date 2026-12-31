// Admin email editor + recipient log tests: placeholder validation,
// escaping, override rendering, file-store persistence and redaction,
// and end to end over a mock Resend capture (save, real send, test
// send, filters, detail, reset, admin-only, setup-only gating).
// Run: node --test tests/email-editor.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const emailLib = require('../lib/email');
// File store reads DATA_DIR at load, so point it at a temp dir first.
process.env.DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'nautilus-email-editor-store-'));
delete process.env.DATABASE_URL;
const { FileStore } = require('../lib/store');

test('email editor validation: placeholders, secrets, plain errors', () => {
  for (const template of emailLib.listEmailTemplates()) {
    const checked = emailLib.validateEmailTemplateOverride(
      template.id, template.defaultSubject, template.defaultBody);
    assert.strictEqual(checked.ok, true,
      template.id + ' default validates: ' + (checked.error || ''));
    const preview = emailLib.previewEmailTemplate(
      template.id, 'https://app.nautiluscx.com',
      { subject: template.defaultSubject, body: template.defaultBody });
    assert.ok(!preview.subject.includes('{{'), template.id + ' subject');
    assert.ok(!preview.text.includes('{{'), template.id + ' body');
    assert.ok(preview.text.includes('Nautilus™'), template.id + ' footer');
    assert.ok(preview.html.includes('Nautilus™ is our trademark.'),
      template.id + ' html footer');
  }

  const unknown = emailLib.validateEmailTemplateOverride(
    'welcome', 'Hi {{nope}}', 'Body {{welcomeLine}} {{planLine}} {{noteLine}}');
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.error, /Unknown placeholder \{\{nope\}\}/);

  const missing = emailLib.validateEmailTemplateOverride(
    'twoFactorCode', 'Your code', 'Hi {{name}}, no code here.');
  assert.strictEqual(missing.ok, false);
  assert.match(missing.error, /\{\{code\}\}/);

  const codeInSubject = emailLib.validateEmailTemplateOverride(
    'twoFactorCode', 'Code {{code}}',
    'Use {{code}} to {{purposeLine}}.');
  assert.strictEqual(codeInSubject.ok, false);
  assert.match(codeInSubject.error, /cannot go in the subject/);

  const malformed = emailLib.validateEmailTemplateOverride(
    'verify', 'Verify', 'Hi {{name}, confirm.');
  assert.strictEqual(malformed.ok, false);
  assert.match(malformed.error, /not written correctly/);

  const secret = emailLib.validateEmailTemplateOverride(
    'verify', 'Verify',
    'Open https://example.com/verify-email?token=abc123 to confirm.');
  assert.strictEqual(secret.ok, false);
  assert.match(secret.error, /secret link or key/);

  assert.match(emailLib.validateEmailTemplateOverride(
    'verify', 'Verify — now', 'Hi {{name}}.').error, /em dash/);
  assert.strictEqual(emailLib.validateEmailTemplateOverride(
    'nope', 'x', 'y').ok, false);
  assert.strictEqual(emailLib.validateEmailTemplateOverride(
    'verify', '', 'Body').ok, false);
  assert.strictEqual(emailLib.validateEmailTemplateOverride(
    'verify', 'Subject', '   ').ok, false);
});

test('email editor rendering: override escaped, shell and button kept', () => {
  const rendered = emailLib.renderEmailTemplate('passwordReset', {
    name: '<Cam>',
    resetUrl: 'https://app.nautiluscx.com/reset-password?token=real-secret',
  }, {
    subject: 'Reset it, {{name}}',
    body: 'Hi {{name}},\n\n<script>alert(1)</script> Pick a new password.\n\nIgnore this if it was not you.',
  });
  assert.strictEqual(rendered.subject, 'Reset it, <Cam>');
  assert.ok(rendered.text.includes('<script>alert(1)</script>'),
    'plain text keeps the words');
  assert.ok(rendered.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'),
    'edited HTML is escaped');
  assert.ok(!rendered.html.includes('<script>alert'), 'no raw HTML');
  assert.ok(rendered.html.includes('&lt;Cam&gt;'), 'name escaped');
  assert.ok(rendered.html.includes('Reset your password'),
    'automatic button kept');
  assert.ok(rendered.text.includes(
    'https://app.nautiluscx.com/reset-password?token=real-secret'),
    'real link rides in the automatic button');
  assert.ok(rendered.html.includes('Nautilus™ is our trademark.'));

  // No override renders exactly the default template.
  const data = { name: 'Cam', verifyUrl: 'https://x.example/verify' };
  assert.deepStrictEqual(
    emailLib.renderEmailTemplate('verify', data, null).subject,
    emailLib.verifyEmail(data).subject);

  // Catalog mapping for shared functions.
  assert.strictEqual(emailLib.catalogIdForTemplate('billing',
    { kind: 'payment_failed' }), 'billingPaymentFailed');
  assert.strictEqual(emailLib.catalogIdForTemplate('usageAlert',
    { audience: 'admin' }), 'usageAlertAdmin');
  assert.strictEqual(emailLib.catalogIdForTemplate('failureAlert',
    { audience: 'customer' }), 'failureAlert');
  assert.strictEqual(emailLib.catalogIdForTemplate('welcome', {}), 'welcome');
});

test('file store: overrides persist, logs filter, secrets redacted', async () => {
  const store = new FileStore();
  await store.setEmailTemplateOverride('welcome', {
    subject: 'Custom welcome', body: 'Body', updatedBy: 'admin@example.com',
  });
  const reopened = new FileStore();
  const override = await reopened.getEmailTemplateOverride('welcome');
  assert.strictEqual(override.subject, 'Custom welcome');
  assert.strictEqual(override.updatedBy, 'admin@example.com');
  assert.ok(override.updatedAt);
  assert.strictEqual(
    (await reopened.getEmailTemplateOverrides()).length, 1);
  assert.strictEqual(
    await reopened.deleteEmailTemplateOverride('welcome'), true);
  assert.strictEqual(
    await reopened.getEmailTemplateOverride('welcome'), null);

  const log = await reopened.addEmailLog({
    template: 'twoFactorCode',
    templateId: 'twoFactorCode',
    recipient: 'Person@Example.com',
    subject: 'Your code is 123456',
    provider: 'resend',
    status: 'sent',
    providerId: 're_1234567890abcdef',
    error: 'see https://app.nautiluscx.com/reset-password?token=sekret',
  });
  assert.strictEqual(log.recipient, 'person@example.com');
  assert.ok(!log.subject.includes('123456'), 'code redacted from subject');
  assert.ok(!log.error.includes('sekret'), 'token redacted from error');
  assert.ok(!JSON.stringify(log).includes('re_1234567890abcdef'),
    'key-shaped provider id redacted');
  await reopened.addEmailLog({
    template: 'billing', templateId: 'billingPaymentFailed',
    recipient: 'other@example.com', subject: 'Payment failed',
    provider: 'smtp', status: 'failed', error: 'SMTP error',
  });

  const byRecipient = await reopened.listEmailLogs(10, { q: 'person@' });
  assert.strictEqual(byRecipient.length, 1);
  assert.strictEqual(byRecipient[0].templateId, 'twoFactorCode');
  const byTemplate = await reopened.listEmailLogs(10,
    { template: 'billingPaymentFailed', status: 'failed' });
  assert.strictEqual(byTemplate.length, 1);
  assert.strictEqual(byTemplate[0].recipient, 'other@example.com');
  assert.strictEqual((await reopened.listEmailLogs(10,
    { template: 'billing' })).length, 1, 'shared template name filters');
  assert.strictEqual((await reopened.listEmailLogs(10,
    { status: 'sent' })).length, 1);

  const detail = await reopened.getEmailLog(log.id);
  assert.strictEqual(detail.recipient, 'person@example.com');
  assert.strictEqual(await reopened.getEmailLog('missing'), null);

  const summary = await reopened.emailTemplateLogSummary();
  const codeSummary = summary.find((row) => row.templateId === 'twoFactorCode');
  assert.strictEqual(codeSummary.sent, 1);
  assert.strictEqual(codeSummary.lastRecipient, 'person@example.com');
  assert.ok(codeSummary.lastSentAt);
});

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-email-ed-'));
  const appPort = 31000 + Math.floor(Math.random() * 2000);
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

test('email editor and recipient log end to end', async (t) => {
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

  const admin = await call('POST', '/api/auth/signup', {
    body: {
      email: 'admin@example.com', password: 'password123',
      name: 'Admin', company: 'Nautilus',
    },
  });
  assert.strictEqual(admin.status, 201);

  // Setup-only session cannot reach admin email endpoints.
  const gated = await call('GET', '/api/admin/email', { cookie: admin.cookie });
  assert.strictEqual(gated.status, 403);
  assert.strictEqual(gated.data.code, 'two_factor_setup_required');
  await enableAuthenticator(call, admin.cookie, 'admin@example.com');

  // Admin-only: anonymous and regular users are refused.
  assert.strictEqual((await call('GET', '/api/admin/email')).status, 401);
  assert.strictEqual((await call('POST',
    '/api/admin/email/templates/welcome',
    { body: { subject: 'x', body: 'y' } })).status, 401);

  const before = await call('GET', '/api/admin/email', { cookie: admin.cookie });
  assert.strictEqual(before.status, 200);
  const welcomeRow = before.data.templates.find((x) => x.id === 'welcome');
  assert.strictEqual(welcomeRow.customized, false);
  assert.ok(welcomeRow.defaultBody.includes('{{welcomeLine}}'));
  assert.ok(welcomeRow.placeholders.some((p) => p.key === 'name'));
  assert.ok(before.data.logs.every((log) =>
    log.recipient && log.templateLabel && log.subject && log.status));

  // Invalid edits name the problem and save nothing.
  const invalid = await call('POST', '/api/admin/email/templates/welcome', {
    cookie: admin.cookie,
    body: { subject: 'Hi {{nope}}', body: 'Body' },
  });
  assert.strictEqual(invalid.status, 400);
  assert.match(invalid.data.error, /Unknown placeholder/);
  const missing = await call('POST', '/api/admin/email/templates/welcome', {
    cookie: admin.cookie,
    body: { subject: 'Welcome', body: 'Hi {{name}}.' },
  });
  assert.strictEqual(missing.status, 400);
  assert.match(missing.data.error, /must|Keep \{\{welcomeLine\}\}/);

  // Save a custom welcome with HTML that must be escaped.
  const saved = await call('POST', '/api/admin/email/templates/welcome', {
    cookie: admin.cookie,
    body: {
      subject: 'Welcome aboard, {{name}}',
      body: 'Hi {{name}},\n\n<b>Custom</b> welcome copy.\n\n{{welcomeLine}}\n\n{{planLine}}\n\n{{noteLine}}',
    },
  });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.data));
  assert.strictEqual(saved.data.preview.customized, true);
  assert.strictEqual(saved.data.preview.subject, 'Welcome aboard, Cameron');
  assert.ok(saved.data.preview.html.includes('&lt;b&gt;Custom&lt;/b&gt;'));
  assert.ok(!saved.data.preview.html.includes('<b>Custom</b>'));

  const preview = await call('GET',
    '/api/admin/email/templates/welcome/preview', { cookie: admin.cookie });
  assert.strictEqual(preview.data.preview.customized, true);
  assert.match(preview.data.preview.editableBody, /Custom/);

  // A real signup send uses the override.
  const user = await call('POST', '/api/auth/signup', {
    body: {
      email: 'user@example.com', password: 'password123',
      name: 'Cam User', company: 'Co',
    },
  });
  assert.strictEqual(user.status, 201);
  const welcomeMail = mailsTo('user@example.com')[0];
  assert.ok(welcomeMail, 'welcome captured');
  assert.strictEqual(welcomeMail.subject, 'Welcome aboard, Cam');
  assert.ok(welcomeMail.text.includes('<b>Custom</b> welcome copy.'));
  assert.ok(welcomeMail.html.includes('&lt;b&gt;Custom&lt;/b&gt;'));
  assert.ok(welcomeMail.text.includes('Nautilus™'));
  const verifyToken = welcomeMail.text.match(/verify-email\?token=([^\s]+)/)[1];

  // Regular user cannot edit, reset, or read logs/detail.
  await enableAuthenticator(call, user.cookie, 'user@example.com');
  assert.strictEqual((await call('GET', '/api/admin/email',
    { cookie: user.cookie })).status, 403);
  assert.strictEqual((await call('POST',
    '/api/admin/email/templates/welcome',
    { cookie: user.cookie, body: { subject: 'x', body: 'y' } })).status, 403);
  assert.strictEqual((await call('POST',
    '/api/admin/email/templates/welcome/reset',
    { cookie: user.cookie, body: {} })).status, 403);

  // Test send uses the override too.
  const testSend = await call('POST', '/api/admin/email/test', {
    cookie: admin.cookie,
    body: { template: 'welcome', to: 'admin@example.com' },
  });
  assert.strictEqual(testSend.status, 200);
  assert.strictEqual(mailsTo('admin@example.com').at(-1).subject,
    '[Test] Welcome aboard, Cameron');
  assert.strictEqual(testSend.data.log.templateId, 'welcome');
  assert.strictEqual(testSend.data.log.templateLabel, 'Welcome and verify');
  assert.strictEqual(testSend.data.log.recipient, 'admin@example.com');

  // Recipient visibility: filters, summary, detail, no secrets.
  const filtered = await call('GET',
    '/api/admin/email?q=user@example.com&template=welcome&status=sent',
    { cookie: admin.cookie });
  assert.strictEqual(filtered.status, 200);
  assert.strictEqual(filtered.data.logs.length, 1);
  const log = filtered.data.logs[0];
  assert.strictEqual(log.recipient, 'user@example.com');
  assert.strictEqual(log.templateId, 'welcome');
  assert.strictEqual(log.templateLabel, 'Welcome and verify');
  assert.strictEqual(log.subject, 'Welcome aboard, Cam');
  assert.strictEqual(log.status, 'sent');
  assert.ok(log.createdAt);
  assert.ok(!JSON.stringify(filtered.data.logs).includes(verifyToken),
    'logs never carry the verification token');

  const summaryRow = filtered.data.templates.find((x) => x.id === 'welcome');
  assert.strictEqual(summaryRow.customized, true);
  assert.ok(summaryRow.sentCount >= 3);
  assert.strictEqual(summaryRow.lastRecipient, 'admin@example.com');
  assert.ok(summaryRow.lastSentAt);

  const detail = await call('GET', '/api/admin/email/logs/' + log.id,
    { cookie: admin.cookie });
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(detail.data.log.recipient, 'user@example.com');
  assert.strictEqual(detail.data.log.bodyStored, false);
  assert.ok(!JSON.stringify(detail.data).includes(verifyToken));
  assert.strictEqual((await call('GET', '/api/admin/email/logs/' + log.id,
    { cookie: user.cookie })).status, 403);
  assert.strictEqual((await call('GET', '/api/admin/email/logs/nope',
    { cookie: admin.cookie })).status, 404);

  const noMatch = await call('GET',
    '/api/admin/email?q=nobody@example.com', { cookie: admin.cookie });
  assert.strictEqual(noMatch.data.logs.length, 0);

  // Reset returns to defaults for preview and test sends.
  const reset = await call('POST',
    '/api/admin/email/templates/welcome/reset',
    { cookie: admin.cookie, body: {} });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.data.removed, true);
  assert.strictEqual(reset.data.preview.customized, false);
  assert.strictEqual(reset.data.preview.subject, 'Welcome to Nautilus');
  const afterReset = await call('POST', '/api/admin/email/test', {
    cookie: admin.cookie,
    body: { template: 'welcome', to: 'admin@example.com' },
  });
  assert.strictEqual(afterReset.status, 200);
  assert.strictEqual(mailsTo('admin@example.com').at(-1).subject,
    '[Test] Welcome to Nautilus');

  // Admin UI wiring: editor primary, recipient log collapsed by
  // default with filters inside it.
  const adminHtml = fs.readFileSync(
    path.join(root, 'public/admin.html'), 'utf8');
  assert.ok(adminHtml.includes('id="email-template-edit"'));
  assert.ok(adminHtml.includes('>Edit email</button>'));
  assert.ok(adminHtml.includes('id="email-template-subject"'));
  assert.ok(adminHtml.includes('id="email-template-body"'));
  assert.ok(adminHtml.includes('id="email-template-cancel"'));
  assert.ok(adminHtml.includes('id="email-template-save"'));
  assert.ok(adminHtml.includes('id="email-template-reset"'));
  assert.ok(adminHtml.includes('Reset to default'));
  const logTag = adminHtml.match(
    /<details class="panel email-log-details" id="email-log-details"[^>]*>/);
  assert.ok(logTag, 'recipient log is a details dropdown');
  assert.ok(!/\bopen\b/.test(logTag[0]), 'recipient log closed by default');
  const logStart = adminHtml.indexOf('id="email-log-details"');
  assert.ok(adminHtml.indexOf('Who emails went to') > logStart);
  assert.ok(adminHtml.indexOf('id="email-log-search"') > logStart,
    'recipient search inside the collapsed log');
  assert.ok(adminHtml.indexOf('id="email-log-template-filter"') > logStart);
  assert.ok(adminHtml.indexOf('id="email-log-status-filter"') > logStart);
  assert.ok(adminHtml.indexOf('id="email-log-detail"') > logStart);
  assert.ok(!adminHtml.includes('—'), 'no em dash in admin');
});
