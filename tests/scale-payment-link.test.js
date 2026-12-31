// Scale payment link email tests: send from the admin Scale flow,
// template override, recipient log with the checkout link redacted,
// reuse of an unexpired link, regeneration of an expired one, and
// the plain failure path that keeps the link copyable.
// Run: node --test tests/scale-payment-link.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');

function startStripeMock() {
  const calls = [];
  let seq = 0;
  let expireNextCheckout = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const params = Object.fromEntries(new URLSearchParams(raw));
      calls.push({ method: req.method, path: req.url, params });
      const json = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'POST' && req.url === '/v1/products') {
        return json(200, { id: 'prod_' + (++seq) });
      }
      if (req.method === 'POST' && req.url === '/v1/prices') {
        return json(200, {
          id: 'price_' + (++seq),
          unit_amount: Number(params.unit_amount),
          currency: params.currency,
          product: params.product,
        });
      }
      if (req.method === 'POST' && /^\/v1\/prices\/.+/.test(req.url)) {
        return json(200, { id: req.url.split('/').pop(), active: false });
      }
      if (req.method === 'POST' && req.url === '/v1/customers') {
        return json(200, { id: 'cus_' + (++seq) });
      }
      if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
        seq += 1;
        const expiresAt = expireNextCheckout
          ? Math.floor(Date.now() / 1000) - 60
          : Number(params.expires_at);
        expireNextCheckout = false;
        return json(200, {
          id: 'cs_test_session' + seq,
          url: 'https://checkout.stripe.com/c/pay/cs_test_session' + seq,
          expires_at: expiresAt,
        });
      }
      return json(404, {
        error: { message: 'mock: unhandled ' + req.method + ' ' + req.url },
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      calls,
      base: 'http://127.0.0.1:' + server.address().port,
      expireNextCheckout() { expireNextCheckout = true; },
      checkoutCount() {
        return calls.filter((c) => c.path === '/v1/checkout/sessions').length;
      },
    }));
  });
}

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-scale-mail-'));
  const appPort = 35000 + Math.floor(Math.random() * 2000);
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
      STRIPE_PRICE_STARTER: '',
      STRIPE_PRICE_GROWTH: '',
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

test('Scale payment link email end to end', async (t) => {
  const stripeMock = await startStripeMock();
  t.after(() => stripeMock.server.close());
  const sent = [];
  let failMail = false;
  const resend = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (failMail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'provider down' }));
      }
      sent.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'email_' + sent.length }));
    });
  });
  await new Promise((r) => resend.listen(0, '127.0.0.1', r));
  t.after(() => resend.close());
  const { call } = await spawnApp(t, {
    STRIPE_API_BASE: stripeMock.base,
    STRIPE_SECRET_KEY: 'sk_test_mock',
    STRIPE_WEBHOOK_SECRET: 'whsec_mock',
    RESEND_API_KEY: 're_test_key',
    RESEND_API_BASE: 'http://127.0.0.1:' + resend.address().port,
  });
  const mailsTo = (email) => sent.filter((m) => m.to.includes(email));
  const signup = async (email, name) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name, company: 'Co' },
    });
    assert.strictEqual(r.status, 201, email);
    await enableAuthenticator(call, r.cookie, email);
    return r;
  };

  const admin = await signup('admin@example.com', 'Admin');
  const customer = await signup('customer@example.com', 'Cam Customer');
  const customerId = customer.data.user.id;

  // No pending Scale yet: plain 400, and non-admins cannot send.
  assert.strictEqual((await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link',
    { cookie: admin.cookie, body: {} })).status, 400);
  assert.strictEqual((await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link',
    { cookie: customer.cookie, body: {} })).status, 403);

  // Template override applies to the Scale payment link email.
  const saved = await call('POST',
    '/api/admin/email/templates/scalePaymentLink', {
      cookie: admin.cookie,
      body: {
        subject: 'Scale for {{name}}: {{amount}} a month',
        body: 'Hi {{name}},\n\nCustom Scale copy: {{amount}} a month for {{checks}} checks. Link expires {{expiresAt}}. Scale starts when you pay.',
      },
    });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.data));

  // Assign Scale at Cameron's tested terms; link is pending.
  const assigned = await call('POST',
    '/api/admin/users/' + customerId + '/scale', {
      cookie: admin.cookie,
      body: { amountCents: 500000, checksLimit: 20000, mode: 'stripe' },
    });
  assert.strictEqual(assigned.status, 200, JSON.stringify(assigned.data));
  assert.strictEqual(assigned.data.scale.status, 'pending');
  const checkoutUrl = assigned.data.scale.checkoutUrl;
  assert.ok(checkoutUrl.includes('checkout.stripe.com'));
  assert.strictEqual(mailsTo('customer@example.com')
    .filter((m) => /Scale/.test(m.subject)).length, 0,
    'assigning alone sends no email');

  // Stale confirmation (wrong amount or recipient) is refused.
  assert.strictEqual((await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link', {
      cookie: admin.cookie,
      body: { email: 'customer@example.com', amountCents: 49900 },
    })).status, 409);
  assert.strictEqual((await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link', {
      cookie: admin.cookie,
      body: { email: 'other@example.com', amountCents: 500000 },
    })).status, 409);

  // Send: customer gets the link with price, checks, and expiry.
  const send = await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link', {
      cookie: admin.cookie,
      body: { email: 'customer@example.com', amountCents: 500000 },
    });
  assert.strictEqual(send.status, 200, JSON.stringify(send.data));
  assert.strictEqual(send.data.sent, true);
  assert.strictEqual(send.data.to, 'customer@example.com');
  assert.strictEqual(send.data.amountCents, 500000);
  assert.strictEqual(send.data.reusedLink, true);
  assert.strictEqual(send.data.checkoutUrl, checkoutUrl);
  const mail = mailsTo('customer@example.com')
    .find((m) => /Scale for/.test(m.subject));
  assert.ok(mail, 'Scale payment link mail captured');
  assert.strictEqual(mail.subject, 'Scale for Cam: $5,000.00 a month');
  assert.ok(mail.text.includes('Custom Scale copy: $5,000.00 a month for 20,000 checks.'));
  assert.ok(mail.text.includes(checkoutUrl), 'button link in plain text');
  assert.ok(mail.html.includes(checkoutUrl), 'button link in HTML');
  assert.ok(mail.text.includes('Nautilus™'));

  // Recipient log: label and recipient visible, link redacted.
  const logs = await call('GET',
    '/api/admin/email?q=customer@example.com&template=scalePaymentLink&status=sent',
    { cookie: admin.cookie });
  assert.strictEqual(logs.status, 200);
  assert.strictEqual(logs.data.logs.length, 1);
  assert.strictEqual(logs.data.logs[0].templateLabel, 'Scale payment link');
  assert.strictEqual(logs.data.logs[0].recipient, 'customer@example.com');
  assert.ok(!JSON.stringify(logs.data).includes(checkoutUrl),
    'checkout link never reaches the log');
  assert.ok(!JSON.stringify(logs.data).includes('cs_test_session'),
    'checkout session id never reaches the log');
  const detail = await call('GET',
    '/api/admin/email/logs/' + logs.data.logs[0].id,
    { cookie: admin.cookie });
  assert.strictEqual(detail.status, 200);
  assert.ok(!JSON.stringify(detail.data).includes(checkoutUrl));

  // Resend reuses the unexpired link: same URL, no new checkout.
  const checkoutsBefore = stripeMock.checkoutCount();
  const resendLink = await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link', {
      cookie: admin.cookie,
      body: { email: 'customer@example.com', amountCents: 500000 },
    });
  assert.strictEqual(resendLink.status, 200);
  assert.strictEqual(resendLink.data.reusedLink, true);
  assert.strictEqual(resendLink.data.checkoutUrl, checkoutUrl);
  assert.strictEqual(stripeMock.checkoutCount(), checkoutsBefore,
    'no duplicate checkout session');

  // Failure path: plain error, link still returned copyable, failed
  // attempt logged.
  failMail = true;
  const failed = await call('POST',
    '/api/admin/users/' + customerId + '/scale/send-link', {
      cookie: admin.cookie,
      body: { email: 'customer@example.com', amountCents: 500000 },
    });
  failMail = false;
  assert.strictEqual(failed.status, 502);
  assert.strictEqual(failed.data.sent, false);
  assert.match(failed.data.error, /did not send\. Copy the link/);
  assert.strictEqual(failed.data.checkoutUrl, checkoutUrl);
  const failedLogs = await call('GET',
    '/api/admin/email?template=scalePaymentLink&status=failed',
    { cookie: admin.cookie });
  assert.strictEqual(failedLogs.data.logs.length, 1);
  assert.strictEqual(failedLogs.data.logs[0].recipient, 'customer@example.com');
  assert.ok(!JSON.stringify(failedLogs.data).includes(checkoutUrl));

  // Expired link: sending regenerates a fresh one for the same
  // terms, no duplicate assignment.
  const second = await signup('second@example.com', 'Second User');
  stripeMock.expireNextCheckout();
  const assignedSecond = await call('POST',
    '/api/admin/users/' + second.data.user.id + '/scale', {
      cookie: admin.cookie,
      body: { amountCents: 49900, checksLimit: 20000, mode: 'stripe' },
    });
  assert.strictEqual(assignedSecond.status, 200);
  const expiredUrl = assignedSecond.data.scale.checkoutUrl;
  const regenerated = await call('POST',
    '/api/admin/users/' + second.data.user.id + '/scale/send-link', {
      cookie: admin.cookie,
      body: { email: 'second@example.com', amountCents: 49900 },
    });
  assert.strictEqual(regenerated.status, 200, JSON.stringify(regenerated.data));
  assert.strictEqual(regenerated.data.sent, true);
  assert.strictEqual(regenerated.data.reusedLink, false);
  assert.notStrictEqual(regenerated.data.checkoutUrl, expiredUrl);
  const secondMail = mailsTo('second@example.com')
    .find((m) => /Scale for/.test(m.subject));
  assert.ok(secondMail.text.includes(regenerated.data.checkoutUrl));
  assert.ok(!secondMail.text.includes(expiredUrl));
  const secondDetail = await call('GET',
    '/api/admin/users/' + second.data.user.id, { cookie: admin.cookie });
  assert.strictEqual(secondDetail.data.customer.scaleStatus, 'pending');
  assert.strictEqual(secondDetail.data.customer.scaleAmountCents, 49900);
  assert.strictEqual(secondDetail.data.customer.scaleCheckoutUrl,
    regenerated.data.checkoutUrl);

  // UI wiring: send button beside copy, confirm names recipient and
  // amount, failure keeps the link copyable.
  const adminHtml = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
  assert.ok(adminHtml.includes('id="send-scale-link"'));
  assert.ok(adminHtml.includes('>Send payment link</button>'));
  assert.ok(adminHtml.includes('id="copy-scale-link"'));
  assert.ok(adminHtml.includes('/scale/send-link'));
  assert.ok(adminHtml.includes('Send the Scale payment link to " + c.email'));
  assert.ok(adminHtml.includes('Scale starts when they pay'));
  assert.ok(!adminHtml.includes('—'), 'no em dash in admin');
});
