// Scale pricing tests: highest tier, custom price and checks assigned
// per customer by the admin. Stripe mode moves a live subscription or
// makes a payment link. Stripe only: no pay-outside-Stripe option.
// Run: node --test tests/scale-pricing.test.js
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const stripe = require('../lib/stripe');

// Minimal Stripe mock: products, prices (with metadata), customers,
// checkout sessions, and subscriptions that can be fetched and updated.
function startStripeMock() {
  const calls = [];
  const prices = new Map();
  const subscriptions = new Map();
  let seq = 0;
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
      const priceMatch = req.url.match(/^\/v1\/prices\/(.+)$/);
      if (req.method === 'GET' && priceMatch) {
        const price = prices.get(decodeURIComponent(priceMatch[1]));
        if (!price) return json(404, { error: { message: 'No such price: ' + priceMatch[1] } });
        return json(200, price);
      }
      if (req.method === 'POST' && priceMatch) { // archive
        const price = prices.get(decodeURIComponent(priceMatch[1]));
        if (price) price.active = params.active !== 'false';
        return json(200, price || { id: priceMatch[1], active: false });
      }
      if (req.method === 'POST' && req.url === '/v1/products') {
        return json(200, { id: 'prod_' + (++seq), ...params });
      }
      if (req.method === 'POST' && /^\/v1\/products\/.+/.test(req.url)) {
        return json(200, { id: req.url.split('/').pop(), ...params });
      }
      if (req.method === 'POST' && req.url === '/v1/prices') {
        const price = {
          id: 'price_' + (++seq),
          active: true,
          unit_amount: Number(params.unit_amount),
          currency: params.currency,
          recurring: { interval: params['recurring[interval]'] },
          product: params.product,
          metadata: {
            plan: params['metadata[plan]'],
            user_id: params['metadata[user_id]'],
            checks_limit: params['metadata[checks_limit]'],
          },
        };
        prices.set(price.id, price);
        return json(200, price);
      }
      if (req.method === 'POST' && req.url === '/v1/customers') {
        return json(200, { id: 'cus_' + (++seq) });
      }
      if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
        return json(200, {
          id: 'cs_' + (++seq),
          url: 'https://checkout.example/session_' + seq,
          expires_at: Number(params.expires_at) || null,
        });
      }
      const subMatch = req.url.match(/^\/v1\/subscriptions\/(.+)$/);
      if (req.method === 'GET' && subMatch) {
        const sub = subscriptions.get(decodeURIComponent(subMatch[1]));
        if (!sub) {
          return json(404, { error: { message: 'No such subscription: ' + subMatch[1] } });
        }
        return json(200, sub);
      }
      if (req.method === 'POST' && subMatch) {
        const sub = subscriptions.get(decodeURIComponent(subMatch[1]));
        if (!sub) {
          return json(404, { error: { message: 'No such subscription: ' + subMatch[1] } });
        }
        const item = sub.items.data.find((i) => i.id === params['items[0][id]']);
        if (item) {
          item.price = prices.get(params['items[0][price]']) ||
            { id: params['items[0][price]'] };
        }
        sub.metadata = {
          ...(sub.metadata || {}),
          user_id: params['metadata[user_id]'],
          plan: params['metadata[plan]'],
        };
        return json(200, sub);
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/subscriptions?')) {
        return json(200, { data: [...subscriptions.values()], has_more: false });
      }
      return json(404, { error: { message: 'mock: unhandled ' + req.method + ' ' + req.url } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, calls, prices, subscriptions,
      base: 'http://127.0.0.1:' + server.address().port,
    }));
  });
}

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-scale-'));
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
      EMAIL_PROVIDER: 'none',
      STRIPE_PRICE_STARTER: '',
      STRIPE_PRICE_GROWTH: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body, raw, headers } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(headers || {}) },
      body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body)),
    });
    const setCookie = res.headers.get('set-cookie');
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: setCookie ? setCookie.split(';')[0] : cookie,
    };
  };
  const webhook = async (type, object) => {
    const event = JSON.stringify({ type, data: { object } });
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', 'whsec_mock')
      .update(ts + '.' + event).digest('hex');
    return call('POST', '/api/stripe/webhook', {
      raw: event,
      headers: { 'stripe-signature': 't=' + ts + ',v1=' + sig },
    });
  };
  return { base, call, webhook };
}

test('Scale plan shape and term validation', async () => {
  assert.deepEqual(stripe.PLANS.scale,
    { name: 'Scale', checksLimit: null, amountCents: null, custom: true });
  assert.ok(!stripe.PAID_PLANS.includes('scale'),
    'Scale is never sold through the public checkout');
  const pricing = await stripe.getPricing({
    async getSetting() { return null; },
  });
  assert.deepEqual(pricing.scale,
    { name: 'Scale', checksLimit: null, amountCents: null, custom: true },
    'no global Scale price or limit');
  assert.deepEqual(
    stripe.validateScaleInput({ amountCents: 49900, checksLimit: 20000 }),
    { amountCents: 49900, checksLimit: 20000 });
  assert.deepEqual(
    stripe.validateScaleInput({ amountCents: 10000000, checksLimit: 10000000 }),
    { amountCents: 10000000, checksLimit: 10000000 },
    'negotiated deals can go above the Starter/Growth ceiling');
  for (const bad of [
    null, {},
    { amountCents: 99, checksLimit: 20000 },
    { amountCents: 10000001, checksLimit: 20000 },
    { amountCents: 49900.5, checksLimit: 20000 },
    { amountCents: 49900, checksLimit: 0 },
    { amountCents: 49900, checksLimit: 10000001 },
    { amountCents: '49900', checksLimit: 20000 },
  ]) {
    assert.throws(() => stripe.validateScaleInput(bad),
      (err) => err.status === 400, JSON.stringify(bad));
  }
});

test('admin Scale UI: read-only terms, Edit button, no other name', () => {
  const admin = read('public/admin.html');
  for (const line of [
    '<h2>Scale</h2>',
    '<div class="profile-value">Custom</div>',
    'No Scale customers yet.',
    'id="pricing-scale-count"',
    'id="pricing-scale-mrr"',
    'id="pricing-scale-avg-price"',
    'id="pricing-scale-avg-checks"',
    'id="pricing-scale-assign"',
    'showSection("customers")',
    'id="pricing-scale-customers"',
    'id="detail-edit-scale"',
    '["free","starter","growth","scale"]',
    'Scale: custom price and checks',
    'if (plan === "scale") { openCustomer(id, true); return; }',
    'if ($("detail-plan").value === "scale") openScaleAssign();',
    'if (plan === "scale") { openScaleAssign(); return; }',
    'if (openScale) openScaleAssign();',
    'id="detail-scale-price-value"',
    'id="detail-scale-checks-value"',
    'id="detail-scale-mode-value"',
    'Stripe only. A live subscription moves',
    'Copy payment link',
    '"/scale"',
    '["Scale", (mix && mix.scale) || 0',
  ]) assert.ok(admin.includes(line), line);
  assert.ok(!admin.includes('Assign Scale from Customers'), 'Scale card has no explanatory paragraph');
  assert.ok(!/outside Stripe/i.test(admin), 'no pay-outside-Stripe option in the admin');
  assert.ok(!admin.includes('id="detail-scale-mode"'), 'no How they pay dropdown');
  assert.ok(!/outside Stripe/i.test(read('server.js')), 'server has no outside-Stripe route');
  assert.ok(!/enterprise/i.test(admin), 'called Scale, not the other name');
  assert.ok(!admin.includes('\u2014'), 'admin has no em dash');

  const dashboard = read('public/dashboard.html');
  assert.ok(dashboard.includes('Scale is custom pricing agreed with us'));
  assert.ok(dashboard.includes('u.plan === "scale"'),
    'Scale customers get no self-serve downgrade buttons');
  assert.ok(!dashboard.includes('\u2014'), 'dashboard has no em dash');

  const server = read('server.js');
  assert.ok(!/enterprise/i.test(server), 'called Scale in the server too');
});

test('assign Scale end to end over mock Stripe', async (t) => {
  const mock = await startStripeMock();
  t.after(() => mock.server.close());
  const { call, webhook } = await spawnApp(t, {
    STRIPE_API_BASE: mock.base,
    STRIPE_SECRET_KEY: 'sk_test_mock',
    STRIPE_WEBHOOK_SECRET: 'whsec_mock',
  });
  const signup = async (email, name) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name, company: 'Co' },
    });
    assert.equal(r.status, 201, email);
    await enableAuthenticator(call, r.cookie, email);
    return r;
  };
  const admin = await signup('admin@example.com', 'Admin');
  const member = await signup('member@example.com', 'Member');
  const prospect = await signup('prospect@example.com', 'Prospect');
  const outsider = await signup('outsider@example.com', 'Outsider');
  const memberId = member.data.user.id;
  const prospectId = prospect.data.user.id;
  const outsiderId = outsider.data.user.id;

  // Gated, validated, and never through the generic plan endpoints.
  let r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    body: { amountCents: 49900, checksLimit: 20000, mode: 'stripe' },
  });
  assert.equal(r.status, 401);
  r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    cookie: member.cookie,
    body: { amountCents: 49900, checksLimit: 20000, mode: 'stripe' },
  });
  assert.equal(r.status, 403, 'non-admin cannot assign Scale');
  r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 50, checksLimit: 20000, mode: 'stripe' },
  });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Scale price/);
  r = await call('POST', '/api/admin/users/' + memberId + '/plan', {
    cookie: admin.cookie, body: { plan: 'scale' },
  });
  assert.equal(r.status, 400, 'Scale needs its price and checks');
  assert.match(r.data.error, /Scale section/);
  r = await call('POST', '/api/admin/users', {
    cookie: admin.cookie,
    body: { email: 'new@example.com', name: 'New', plan: 'scale' },
  });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /assign Scale/);
  r = await call('POST', '/api/billing/checkout', {
    cookie: member.cookie, body: { plan: 'scale' },
  });
  assert.equal(r.status, 400, 'no self-serve Scale checkout');

  // Member is a paying Growth customer first, via webhook.
  const growthPrice = {
    id: 'price_growth_mock', unit_amount: 14900,
    metadata: { plan: 'growth', checks_limit: '5000' },
  };
  mock.prices.set(growthPrice.id, growthPrice);
  mock.subscriptions.set('sub_member', {
    id: 'sub_member', status: 'active', customer: 'cus_member',
    metadata: { user_id: String(memberId), plan: 'growth' },
    current_period_end: Math.floor(Date.now() / 1000) + 86400,
    items: { data: [{ id: 'si_member', price: growthPrice }] },
  });
  r = await webhook('customer.subscription.created',
    mock.subscriptions.get('sub_member'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('GET', '/api/dashboard', { cookie: member.cookie });
  assert.equal(r.data.user.plan, 'growth');
  assert.equal(r.data.user.checksLimit, 5000);

  // Assign Scale: their live subscription moves to a custom price.
  r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 49900, checksLimit: 20000, mode: 'stripe' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.scale.status, 'active');
  assert.equal(r.data.user.plan, 'scale');
  assert.equal(r.data.user.checksLimit, 20000, 'new checks right away');
  assert.equal(r.data.user.scaleAmountCents, 49900);
  const productCreate = mock.calls.find(
    (c) => c.method === 'POST' && c.path === '/v1/products');
  assert.equal(productCreate.params.name, 'Nautilus Scale');
  assert.match(productCreate.params.description, /20,000 claim-photo checks/);
  const priceCreate = mock.calls.find(
    (c) => c.method === 'POST' && c.path === '/v1/prices');
  assert.equal(priceCreate.params.unit_amount, '49900');
  assert.equal(priceCreate.params['recurring[interval]'], 'month');
  assert.equal(priceCreate.params['metadata[plan]'], 'scale');
  assert.equal(priceCreate.params['metadata[user_id]'], String(memberId));
  assert.equal(priceCreate.params['metadata[checks_limit]'], '20000');
  const subUpdate = mock.calls.find(
    (c) => c.method === 'POST' && c.path === '/v1/subscriptions/sub_member');
  assert.equal(subUpdate.params['items[0][id]'], 'si_member');
  assert.equal(subUpdate.params.proration_behavior, 'none',
    'new price from the next renewal, no surprise charge');
  assert.equal(subUpdate.params['metadata[plan]'], 'scale');

  // Admin detail, Pricing list, MRR, and plan mix all show the deal.
  r = await call('GET', '/api/admin/users/' + memberId, { cookie: admin.cookie });
  assert.equal(r.data.customer.plan, 'scale');
  assert.equal(r.data.customer.scaleAmountCents, 49900);
  assert.equal(r.data.customer.scaleChecksLimit, 20000);
  assert.equal(r.data.customer.scaleStatus, 'active');
  assert.ok(r.data.customer.scaleStripePriceId);
  const firstScalePriceId = r.data.customer.scaleStripePriceId;
  r = await call('GET', '/api/admin/pricing', { cookie: admin.cookie });
  assert.equal(r.data.pricing.scale.amountCents, null, 'still no global Scale price');
  assert.equal(r.data.scaleCustomers.length, 1);
  assert.equal(r.data.scaleCustomers[0].email, 'member@example.com');
  assert.equal(r.data.scaleCustomers[0].scaleAmountCents, 49900);
  r = await call('GET', '/api/admin/overview', { cookie: admin.cookie });
  assert.equal(r.data.totals.paidUsers, 1);
  assert.equal(r.data.totals.estimatedMrr, 499, 'Scale counts at its custom price');
  assert.equal(r.data.analytics.planMix.scale, 1);

  // Saving the same terms again creates nothing new.
  const priceCreatesBefore = mock.calls.filter(
    (c) => c.method === 'POST' && c.path === '/v1/prices').length;
  r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 49900, checksLimit: 20000, mode: 'stripe' },
  });
  assert.equal(r.data.noChange, true);
  assert.equal(mock.calls.filter(
    (c) => c.method === 'POST' && c.path === '/v1/prices').length,
    priceCreatesBefore);

  // Paying outside Stripe is not an option, even with a live sub.
  r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 39900, checksLimit: 15000, mode: 'manual' },
  });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Stripe only/);

  // Renegotiated down: exact terms apply, old price archived. The
  // never-worsen max for standard plans must not block an agreed cut.
  r = await call('POST', '/api/admin/users/' + memberId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 39900, checksLimit: 15000, mode: 'stripe' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.user.checksLimit, 15000, 'agreed checks cut applies exactly');
  assert.equal(mock.prices.get(firstScalePriceId).active, false,
    'replaced Scale price archived');
  r = await webhook('customer.subscription.updated',
    mock.subscriptions.get('sub_member'));
  assert.equal(r.status, 200);
  r = await call('GET', '/api/dashboard', { cookie: member.cookie });
  assert.equal(r.data.user.plan, 'scale');
  assert.equal(r.data.user.checksLimit, 15000, 'renewal webhook keeps exact terms');
  assert.equal(r.data.user.scaleAmountCents, 39900);

  // Prospect has no subscription: payment link, plan unchanged until paid.
  r = await call('POST', '/api/admin/users/' + prospectId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 99900, checksLimit: 50000, mode: 'stripe' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.scale.status, 'pending');
  assert.ok(r.data.scale.checkoutUrl);
  assert.equal(r.data.user.plan, 'free', 'Scale starts when they pay');
  assert.equal(r.data.user.checksLimit, 20);
  const checkoutCreate = mock.calls.find(
    (c) => c.path === '/v1/checkout/sessions');
  assert.equal(checkoutCreate.params.mode, 'subscription');
  assert.equal(checkoutCreate.params['metadata[plan]'], 'scale');
  assert.equal(checkoutCreate.params['metadata[checks_limit]'], '50000');
  assert.equal(checkoutCreate.params['subscription_data[metadata][plan]'], 'scale');
  const pendingLink = r.data.scale.checkoutUrl;
  r = await call('POST', '/api/admin/users/' + prospectId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 99900, checksLimit: 50000, mode: 'stripe' },
  });
  assert.equal(r.data.noChange, true, 'same terms reuse the live payment link');
  assert.equal(r.data.scale.checkoutUrl, pendingLink);
  assert.equal(mock.calls.filter(
    (c) => c.path === '/v1/checkout/sessions').length, 1);
  r = await call('GET', '/api/admin/users/' + prospectId, { cookie: admin.cookie });
  assert.equal(r.data.customer.scaleStatus, 'pending');
  assert.equal(r.data.customer.scaleCheckoutUrl, pendingLink,
    'link is on their customer page for the admin to copy');

  // They pay: checkout webhook pulls the subscription and Scale starts.
  const prospectPriceId = r.data.customer.scaleStripePriceId;
  mock.subscriptions.set('sub_prospect', {
    id: 'sub_prospect', status: 'active',
    customer: r.data.customer.stripeCustomerId,
    metadata: { user_id: String(prospectId), plan: 'scale' },
    current_period_end: Math.floor(Date.now() / 1000) + 86400,
    items: { data: [{ id: 'si_prospect', price: mock.prices.get(prospectPriceId) }] },
  });
  r = await webhook('checkout.session.completed', {
    id: 'cs_prospect', customer: mock.subscriptions.get('sub_prospect').customer,
    subscription: 'sub_prospect', client_reference_id: String(prospectId),
    amount_total: 99900, currency: 'usd',
    metadata: {
      user_id: String(prospectId), plan: 'scale',
      checks_limit: '50000', amount_cents: '99900',
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('GET', '/api/dashboard', { cookie: prospect.cookie });
  assert.equal(r.data.user.plan, 'scale');
  assert.equal(r.data.user.checksLimit, 50000);
  assert.equal(r.data.user.scaleAmountCents, 99900);
  assert.equal(r.data.user.scaleStatus, 'active');

  // No outside-Stripe assignment: rejected, plan untouched, no MRR.
  r = await call('POST', '/api/admin/users/' + outsiderId + '/scale', {
    cookie: admin.cookie,
    body: { amountCents: 25000, checksLimit: 10000, mode: 'manual' },
  });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(r.data.error, /Stripe only/);
  r = await call('GET', '/api/dashboard', { cookie: outsider.cookie });
  assert.equal(r.data.user.plan, 'free', 'rejected assignment changes nothing');
  assert.equal(r.data.user.scaleAmountCents, null);
  r = await call('GET', '/api/admin/overview', { cookie: admin.cookie });
  assert.equal(r.data.totals.paidUsers, 2);
  assert.equal(r.data.totals.estimatedMrr, 399 + 999);
  assert.equal(r.data.analytics.planMix.scale, 2);

  // Moving off Scale clears the custom terms.
  r = await call('POST', '/api/admin/users/' + memberId + '/plan', {
    cookie: admin.cookie, body: { plan: 'growth' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.scaleAmountCents, null);
  r = await call('GET', '/api/admin/pricing', { cookie: admin.cookie });
  assert.ok(!r.data.scaleCustomers.some((u) => u.email === 'member@example.com'));

  // Cancellation drops to Free and clears Scale terms.
  const canceled = {
    ...mock.subscriptions.get('sub_prospect'), status: 'canceled',
  };
  r = await webhook('customer.subscription.deleted', canceled);
  assert.equal(r.status, 200);
  r = await call('GET', '/api/dashboard', { cookie: prospect.cookie });
  assert.equal(r.data.user.plan, 'free');
  assert.equal(r.data.user.checksLimit, 20);
  assert.equal(r.data.user.scaleAmountCents, null);
  assert.equal(r.data.user.scaleStatus, null);
});
