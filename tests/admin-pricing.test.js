// Admin Pricing tests: editable Starter/Growth price and checks, saved to
// settings, new Stripe monthly price on save, dynamic landing/dashboard
// figures, old Price IDs still mapping for existing subscriptions.
// Run: node --test tests/admin-pricing.test.js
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

// In-memory store with the settings + plan-limit surface pricing uses.
function fakeStore(users = []) {
  const settings = {};
  return {
    settings,
    users,
    async getSetting(k) { return settings[k] == null ? null : settings[k]; },
    async setSetting(k, v) { settings[k] = String(v); },
    async updatePlanChecksLimit(plan, from, to) {
      let n = 0;
      for (const u of users) {
        if (u.plan === plan && u.checks_limit === from) { u.checks_limit = to; n++; }
      }
      return n;
    },
    async raisePlanChecksLimit(plan, to) {
      let n = 0;
      for (const u of users) {
        if (u.plan === plan && u.checks_limit < to) { u.checks_limit = to; n++; }
      }
      return n;
    },
  };
}

// Minimal Stripe mock: products, prices, customers, checkout, subscriptions.
// Records every call; failPriceFor makes price creation fail for a product
// whose description mentions that many checks.
function startStripeMock() {
  const calls = [];
  const prices = new Map();
  let seq = 0;
  const state = { failPriceChecks: null, subscriptions: [], failSubscriptionUpdate: false };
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
        if (state.failPriceChecks &&
            params['metadata[checks_limit]'] === String(state.failPriceChecks)) {
          return json(402, { error: { message: 'Card declined by mock' } });
        }
        const price = {
          id: 'price_' + (++seq),
          active: true,
          unit_amount: Number(params.unit_amount),
          currency: params.currency,
          recurring: { interval: params['recurring[interval]'] },
          product: params.product,
        };
        prices.set(price.id, price);
        return json(200, price);
      }
      if (req.method === 'POST' && req.url === '/v1/customers') {
        return json(200, { id: 'cus_' + (++seq) });
      }
      if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
        return json(200, { id: 'cs_' + (++seq), url: 'https://checkout.example/session' });
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/subscriptions?')) {
        const q = new URLSearchParams(req.url.split('?')[1]);
        const after = q.get('starting_after');
        let list = state.subscriptions;
        if (after) list = list.slice(list.findIndex((x) => x.id === after) + 1);
        const page = list.slice(0, 2); // tiny pages, to prove pagination
        return json(200, { data: page, has_more: list.length > page.length });
      }
      if (req.method === 'POST' && /^\/v1\/subscriptions\/.+/.test(req.url)) {
        if (state.failSubscriptionUpdate) {
          return json(402, { error: { message: 'Subscription update declined by mock' } });
        }
        const sub = state.subscriptions.find((x) => x.id === req.url.split('/').pop());
        const item = sub && sub.items.data.find((i) => i.id === params['items[0][id]']);
        if (item) item.price = prices.get(params['items[0][price]']) || { id: params['items[0][price]'] };
        return json(200, sub || { id: req.url.split('/').pop() });
      }
      if (req.method === 'GET' && /^\/v1\/subscriptions\/.+/.test(req.url)) {
        return json(200, { id: req.url.split('/').pop(), status: 'active', metadata: {} });
      }
      return json(404, { error: { message: 'mock: unhandled ' + req.method + ' ' + req.url } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, calls, prices, state,
      base: 'http://127.0.0.1:' + server.address().port,
    }));
  });
}

function withStripeEnv(t, mock) {
  const saved = { ...process.env };
  process.env.STRIPE_API_BASE = mock.base;
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
  delete process.env.STRIPE_PRICE_STARTER;
  delete process.env.STRIPE_PRICE_GROWTH;
  t.after(() => {
    for (const k of ['STRIPE_API_BASE', 'STRIPE_SECRET_KEY',
      'STRIPE_PRICE_STARTER', 'STRIPE_PRICE_GROWTH']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    mock.server.close();
  });
}

test('getPricing: defaults, stored values win, corrupt values fall back', async () => {
  const store = fakeStore();
  let pricing = await stripe.getPricing(store);
  assert.deepEqual(pricing.starter, { name: 'Starter', amountCents: 4900, checksLimit: 1000 });
  assert.deepEqual(pricing.growth, { name: 'Growth', amountCents: 14900, checksLimit: 5000 });
  assert.deepEqual(pricing.free, { name: 'Free', amountCents: 0, checksLimit: 20 });

  await store.setSetting('pricing_starter_amount_cents', '5900');
  await store.setSetting('pricing_starter_checks_limit', '1200');
  await store.setSetting('pricing_growth_amount_cents', 'not-a-number');
  await store.setSetting('pricing_growth_checks_limit', '0');
  pricing = await stripe.getPricing(store);
  assert.deepEqual(pricing.starter, { name: 'Starter', amountCents: 5900, checksLimit: 1200 });
  assert.deepEqual(pricing.growth, { name: 'Growth', amountCents: 14900, checksLimit: 5000 },
    'corrupt stored values fall back per field, never to zero');
});

test('validatePricingInput: bounds and shape', () => {
  const ok = stripe.validatePricingInput({
    starter: { amountCents: 100, checksLimit: 1 },
    growth: { amountCents: 1000000, checksLimit: 1000000 },
  });
  assert.equal(ok.starter.amountCents, 100);
  for (const bad of [
    null,
    { starter: { amountCents: 4900, checksLimit: 1000 } },
    { starter: { amountCents: 99, checksLimit: 1000 }, growth: { amountCents: 14900, checksLimit: 5000 } },
    { starter: { amountCents: 4900.5, checksLimit: 1000 }, growth: { amountCents: 14900, checksLimit: 5000 } },
    { starter: { amountCents: 4900, checksLimit: 0 }, growth: { amountCents: 14900, checksLimit: 5000 } },
    { starter: { amountCents: 4900, checksLimit: 1000.5 }, growth: { amountCents: 14900, checksLimit: 5000 } },
    { starter: { amountCents: '4900', checksLimit: 1000 }, growth: { amountCents: 14900, checksLimit: 5000 } },
  ]) {
    assert.throws(() => stripe.validatePricingInput(bad),
      (err) => err.status === 400, JSON.stringify(bad));
  }
});

test('updatePricing: price rise keeps existing price, checks rise raises existing limits', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  const users = [
    { plan: 'starter', checks_limit: 1000 },
    { plan: 'starter', checks_limit: 777 }, // custom, must stay
    { plan: 'growth', checks_limit: 5000 },
  ];
  const store = fakeStore(users);
  await store.setSetting('stripe_price_starter', 'price_old_starter');
  mock.prices.set('price_old_starter', {
    id: 'price_old_starter', active: true, unit_amount: 4900,
    currency: 'usd', recurring: { interval: 'month' },
  });

  const result = await stripe.updatePricing(store, {
    starter: { amountCents: 5900, checksLimit: 1200 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  });
  assert.deepEqual(result.changed, ['starter']);
  assert.deepEqual(result.createdMissingStripePrices, ['growth'],
    'unchanged Growth had no Stripe price, so the save creates one');
  assert.equal(result.pricing.starter.amountCents, 5900);
  assert.equal(result.updatedUsers.starter, 2, 'both existing Starter customers raised');
  assert.equal(result.migratedSubscriptions.starter, 0, 'nobody moved up to a dearer price');
  assert.equal(users[0].checks_limit, 1200, 'existing subscriber gets the higher checks');
  assert.equal(users[1].checks_limit, 1200, 'below-standard limit raised to the new standard');
  assert.equal(users[2].checks_limit, 5000);

  const priceCreates = mock.calls.filter((c) => c.method === 'POST' && c.path === '/v1/prices');
  assert.equal(priceCreates.length, 2,
    'new Stripe prices for changed Starter and missing Growth');
  const starterCreate = priceCreates.find((c) => c.params['metadata[plan]'] === 'starter');
  assert.equal(starterCreate.params.unit_amount, '5900');
  assert.equal(starterCreate.params['recurring[interval]'], 'month');
  assert.equal(starterCreate.params['metadata[checks_limit]'], '1200');
  const growthCreate = priceCreates.find((c) => c.params['metadata[plan]'] === 'growth');
  assert.equal(growthCreate.params.unit_amount, '14900');
  assert.equal(growthCreate.params['metadata[checks_limit]'], '5000');
  const newId = result.stripePriceIds.starter;
  assert.ok(newId);
  assert.equal(await store.getSetting('stripe_price_starter'), newId);
  assert.equal(await store.getSetting('stripe_price_growth'), result.stripePriceIds.growth);
  assert.equal(await store.getSetting('pricing_starter_amount_cents'), '5900');

  // Checkout resolution reuses the new price; the old one still maps.
  assert.equal(await stripe.ensurePriceId(store, 'starter'), newId);
  assert.equal(await stripe.planForPriceId(store, 'price_old_starter'), 'starter',
    'existing subscriptions on the old price still map to Starter');
  assert.equal(await stripe.planForPriceId(store, newId), 'starter');
  assert.equal(await stripe.planForPriceId(store, 'price_nope'), null);

  // Saving the same values again changes nothing and creates no price,
  // because both plans now have a usable Stripe price cached.
  const again = await stripe.updatePricing(store, {
    starter: { amountCents: 5900, checksLimit: 1200 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  });
  assert.deepEqual(again.changed, []);
  assert.deepEqual(again.createdMissingStripePrices, []);
  assert.equal(mock.calls.filter((c) => c.path === '/v1/prices' && c.method === 'POST').length, 2);
});

test('updatePricing: no-change save creates only the missing Stripe price', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  const users = [{ plan: 'growth', checks_limit: 4000 }];
  const store = fakeStore(users);
  // Starter already provisioned; Growth has never had a checkout, so it
  // has no Stripe price yet (the live bug: save said "No changes").
  await store.setSetting('stripe_price_starter', 'price_starter_live');
  mock.prices.set('price_starter_live', {
    id: 'price_starter_live', active: true, unit_amount: 4900,
    currency: 'usd', recurring: { interval: 'month' },
    metadata: { plan: 'starter', checks_limit: '1000' },
  });
  // A historical Growth subscriber paying more than the live price.
  mock.state.subscriptions = [
    { id: 'sub_growth_hist', status: 'active', items: { data: [{ id: 'si_g', price: { id: 'price_growth_hist', unit_amount: 17900, metadata: { plan: 'growth', checks_limit: '5000' } } }] } },
  ];
  const defaults = {
    starter: { amountCents: 4900, checksLimit: 1000 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  };
  const result = await stripe.updatePricing(store, defaults);
  assert.deepEqual(result.changed, [], 'pricing itself did not change');
  assert.deepEqual(result.createdMissingStripePrices, ['growth']);
  assert.equal(result.stripePriceIds.starter, null, 'valid Starter price left alone');
  assert.ok(result.stripePriceIds.growth);
  assert.equal(await store.getSetting('stripe_price_starter'), 'price_starter_live');
  assert.equal(await store.getSetting('stripe_price_growth'), result.stripePriceIds.growth);
  const priceCreates = mock.calls.filter((c) => c.method === 'POST' && c.path === '/v1/prices');
  assert.equal(priceCreates.length, 1, 'only the missing Growth price is created');
  assert.equal(priceCreates[0].params.unit_amount, '14900');
  assert.equal(priceCreates[0].params['recurring[interval]'], 'month');
  assert.equal(priceCreates[0].params['metadata[plan]'], 'growth');
  assert.equal(priceCreates[0].params['metadata[checks_limit]'], '5000');
  // Never-worsen still applies on a provisioning save.
  assert.equal(result.migratedSubscriptions.growth, 1,
    'dearer historical Growth subscription moved down to the live price');
  assert.equal(users[0].checks_limit, 5000, 'below-standard Growth limit raised');
  assert.equal(await stripe.ensurePriceId(store, 'growth'), result.stripePriceIds.growth,
    'checkout reuses the provisioned price');

  // A second no-change save is a true no-op now.
  const again = await stripe.updatePricing(store, defaults);
  assert.deepEqual(again.changed, []);
  assert.deepEqual(again.createdMissingStripePrices, []);
  assert.equal(mock.calls.filter((c) => c.method === 'POST' && c.path === '/v1/prices').length, 1);
});

test('updatePricing: no-change save replaces gone or stale cached prices', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  const store = fakeStore();
  await store.setSetting('stripe_price_starter', 'price_from_test_mode'); // not in mock: gone
  await store.setSetting('stripe_price_growth', 'price_growth_stale');
  mock.prices.set('price_growth_stale', {
    id: 'price_growth_stale', active: true, unit_amount: 12900, // live is 14900
    currency: 'usd', recurring: { interval: 'month' },
    metadata: { plan: 'growth', checks_limit: '5000' },
  });
  const result = await stripe.updatePricing(store, {
    starter: { amountCents: 4900, checksLimit: 1000 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  });
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.createdMissingStripePrices, ['starter', 'growth']);
  assert.equal(mock.prices.get(result.stripePriceIds.starter).unit_amount, 4900);
  assert.equal(mock.prices.get(result.stripePriceIds.growth).unit_amount, 14900);
  assert.equal(await store.getSetting('stripe_price_starter'), result.stripePriceIds.starter);
  assert.equal(await store.getSetting('stripe_price_growth'), result.stripePriceIds.growth);
  assert.equal(await stripe.planForPriceId(store, 'price_from_test_mode'), 'starter',
    'replaced ID kept in history for existing subscriptions');
  assert.equal(await stripe.planForPriceId(store, 'price_growth_stale'), 'growth');
});

test('updatePricing: no-change save with env price or no billing creates nothing', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  process.env.STRIPE_PRICE_GROWTH = 'price_env_growth';
  const store = fakeStore();
  await store.setSetting('stripe_price_starter', 'price_starter_live');
  mock.prices.set('price_starter_live', {
    id: 'price_starter_live', active: true, unit_amount: 4900,
    currency: 'usd', recurring: { interval: 'month' },
    metadata: { plan: 'starter', checks_limit: '1000' },
  });
  const defaults = {
    starter: { amountCents: 4900, checksLimit: 1000 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  };
  const envResult = await stripe.updatePricing(store, defaults);
  assert.deepEqual(envResult.changed, []);
  assert.deepEqual(envResult.createdMissingStripePrices, [],
    'env Price ID counts as provided, and an unchanged save is not refused');
  assert.equal(mock.calls.filter((c) => c.method === 'POST').length, 0);

  delete process.env.STRIPE_PRICE_GROWTH;
  delete process.env.STRIPE_SECRET_KEY;
  const noBilling = await stripe.updatePricing(store, defaults);
  assert.equal(noBilling.billingConfigured, false);
  assert.deepEqual(noBilling.createdMissingStripePrices, [],
    'without billing there is nothing to create a price with');
  assert.equal(await store.getSetting('stripe_price_starter'), 'price_starter_live',
    'unchanged save without billing does not clear a cached price');
  assert.equal(await store.getSetting('stripe_price_growth'), null);
});

test('updatePricing: missing-price creation failure saves nothing, archives orphan', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  mock.state.failPriceChecks = 5000; // Growth creation fails after Starter succeeds
  const store = fakeStore();
  await assert.rejects(
    stripe.updatePricing(store, {
      starter: { amountCents: 4900, checksLimit: 1000 },
      growth: { amountCents: 14900, checksLimit: 5000 },
    }),
    /Card declined by mock/);
  assert.equal(await store.getSetting('stripe_price_starter'), null,
    'no price ID cached on failure, so retrying the save retries provisioning');
  assert.equal(await store.getSetting('stripe_price_growth'), null);
  const archived = [...mock.prices.values()].filter((p) => p.active === false);
  assert.equal(archived.length, 1, 'Starter price created before the failure is archived');
  assert.equal(archived[0].unit_amount, 4900);
});

test('updatePricing: Stripe failure saves nothing and archives the orphan price', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  mock.state.failPriceChecks = 6000; // Growth price creation fails
  const store = fakeStore([{ plan: 'starter', checks_limit: 1000 }]);
  await assert.rejects(
    stripe.updatePricing(store, {
      starter: { amountCents: 5900, checksLimit: 1200 },
      growth: { amountCents: 17900, checksLimit: 6000 },
    }),
    /Card declined by mock/);
  assert.equal(await store.getSetting('pricing_starter_amount_cents'), null,
    'settings untouched on failure');
  assert.equal(store.users[0].checks_limit, 1000, 'user limits untouched on failure');
  const archived = [...mock.prices.values()].filter((p) => p.active === false);
  assert.equal(archived.length, 1, 'the Starter price created before the failure is archived');
  assert.equal(archived[0].unit_amount, 5900);
});

test('updatePricing: env price override refuses the save', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  process.env.STRIPE_PRICE_STARTER = 'price_env';
  const store = fakeStore();
  await assert.rejects(
    stripe.updatePricing(store, {
      starter: { amountCents: 5900, checksLimit: 1000 },
      growth: { amountCents: 14900, checksLimit: 5000 },
    }),
    (err) => err.status === 409 && /STRIPE_PRICE_STARTER/.test(err.message));
  assert.equal(mock.calls.length, 0, 'no Stripe call made');
});

test('updatePricing without billing: saves settings, clears cached price', async (t) => {
  const saved = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  t.after(() => { if (saved !== undefined) process.env.STRIPE_SECRET_KEY = saved; });
  const store = fakeStore();
  await store.setSetting('stripe_price_starter', 'price_old');
  const result = await stripe.updatePricing(store, {
    starter: { amountCents: 3900, checksLimit: 800 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  });
  assert.equal(result.billingConfigured, false);
  assert.equal(result.pricing.starter.amountCents, 3900);
  assert.equal(await store.getSetting('stripe_price_starter'), '',
    'cached price cleared so first checkout mints the new amount');
  assert.equal(await stripe.planForPriceId(store, 'price_old'), 'starter');
});

test('ensurePriceId: stale cached amount mints a correct price', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  const store = fakeStore();
  await store.setSetting('pricing_starter_amount_cents', '5900');
  await store.setSetting('stripe_price_starter', 'price_stale');
  mock.prices.set('price_stale', {
    id: 'price_stale', active: true, unit_amount: 4900,
    currency: 'usd', recurring: { interval: 'month' },
  });
  const id = await stripe.ensurePriceId(store, 'starter');
  assert.notEqual(id, 'price_stale');
  assert.equal(mock.prices.get(id).unit_amount, 5900);
  assert.equal(await stripe.planForPriceId(store, 'price_stale'), 'starter');
});

test('admin, landing, dashboard pricing surfaces are wired and dynamic', () => {
  const admin = read('public/admin.html');
  assert.ok(admin.includes('data-nav="pricing"'), 'Pricing in admin nav');
  assert.ok(admin.includes('data-section="pricing"'), 'Pricing section');
  for (const id of ['pricing-starter-price', 'pricing-starter-checks',
    'pricing-growth-price', 'pricing-growth-checks', 'pricing-save']) {
    assert.ok(admin.includes('id="' + id + '"'), id);
  }
  // Read-only text by default, like the customer profile: values show as
  // plain text, inputs and Save stay hidden until Edit pricing is clicked.
  for (const id of ['pricing-edit', 'pricing-cancel',
    'pricing-starter-price-value', 'pricing-starter-checks-value',
    'pricing-growth-price-value', 'pricing-growth-checks-value']) {
    assert.ok(admin.includes('id="' + id + '"'), id);
  }
  assert.ok(admin.includes('id="pricing-starter-price" min="1" max="10000" step="0.01" inputmode="decimal" readonly style="display:none"'),
    'price input hidden and readonly until editing');
  assert.ok(admin.includes('id="pricing-save" style="display:none"'),
    'Save hidden until editing');
  assert.ok(admin.includes('id="pricing-edit" disabled'),
    'Edit disabled until pricing loads');
  assert.ok(admin.includes('function setPricingEditing(editing)'));
  assert.ok(admin.includes('$("pricing-cancel").addEventListener'));
  assert.ok(admin.includes('/api/admin/pricing'));
  assert.ok(admin.includes('createdMissingStripePrices'),
    'no-change save reports a provisioned Stripe price instead of "No changes"');
  assert.ok(admin.includes('Stripe price created at'));
  assert.ok(admin.includes('Existing subscribers never get a worse deal'),
    'never-worsen rule is stated in the UI');
  assert.ok(!admin.includes('\u2014'), 'admin has no em dash');

  const index = read('public/index.html');
  assert.ok(index.includes('data-price="starter"') && index.includes('data-price="growth"'));
  assert.ok(index.includes('data-checks="starter"') && index.includes('data-checks="growth"'));
  assert.ok(index.includes('/api/pricing'), 'landing reads live pricing');
  assert.ok(index.includes('>$49</span>') && index.includes('>1,000</span> checks included'),
    'static defaults remain as the no-fetch fallback');

  const dashboard = read('public/dashboard.html');
  assert.ok(dashboard.includes('planPriceLabel(d.pricing, "starter")'));
  // Plan details drawer shows only the current plan (Cameron Dec 31 2026):
  // no other-plan comparison sentence, comma numbers via fmt.
  const drawer = dashboard.split('function openPlanDetails()')[1]
    .split('$("gorgias-detail-btn")')[0];
  assert.ok(drawer.includes('planPriceLabel(lastDash.pricing, u.plan)'));
  assert.ok(!drawer.includes('"Starter is "'));
  assert.ok(!drawer.includes('planPriceLabel(lastDash.pricing, "starter")'));
  assert.ok(!drawer.includes('planPriceLabel(lastDash.pricing, "growth")'));
  assert.ok(drawer.includes('esc(fmt(usage.limit))'));
  assert.ok(drawer.includes('esc(fmt(usage.remaining))'));
  assert.ok(drawer.includes('"Your Free plan includes "'));
  // Hero pill shows the plan name only (Cameron Dec 31 2026: keep plan,
  // remove checks), for every plan via cap(u.plan), and clicking it
  // opens the same Plan details drawer as the billing button.
  assert.ok(dashboard.includes(
    '$("hero-plan").textContent = cap(u.plan) + " plan";'),
    'hero pill is plan name only');
  assert.ok(!dashboard.includes(
    '$("hero-plan").textContent = cap(u.plan) + " plan · "'),
    'hero pill has no checks count');
  assert.ok(dashboard.includes(
    '<button class="plan-pill" id="hero-plan-pill" type="button" aria-label="View plan details"'),
    'hero pill is a real button');
  assert.ok(dashboard.includes(
    '$("hero-plan-pill").addEventListener("click", openPlanDetails);'));
  assert.ok(dashboard.includes(
    '$("billing-detail-btn").addEventListener("click", openPlanDetails);'));
  assert.ok(!dashboard.includes('\u2014'), 'dashboard has no em dash');
});

async function spawnApp(t, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-pricing-'));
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
  return { base, call };
}

test('admin pricing end to end over mock Stripe', async (t) => {
  const mock = await startStripeMock();
  t.after(() => mock.server.close());
  const { call } = await spawnApp(t, {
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
  const free = await signup('free@example.com', 'Free');

  // Public pricing shows defaults; admin endpoints are gated.
  let r = await call('GET', '/api/pricing');
  assert.equal(r.data.pricing.starter.amountCents, 4900);
  assert.equal(r.data.pricing.growth.checksLimit, 5000);
  r = await call('GET', '/api/admin/pricing');
  assert.equal(r.status, 401);
  r = await call('POST', '/api/admin/pricing', {
    cookie: member.cookie,
    body: { starter: { amountCents: 5900, checksLimit: 1200 }, growth: { amountCents: 14900, checksLimit: 5000 } },
  });
  assert.equal(r.status, 403, 'non-admin cannot save pricing');

  // Put the member on Starter at the standard limit.
  r = await call('POST', '/api/admin/users/' + member.data.user.id + '/plan', {
    cookie: admin.cookie, body: { plan: 'starter' },
  });
  assert.equal(r.data.user.checksLimit, 1000);

  // Invalid save is a plain 400 and changes nothing.
  r = await call('POST', '/api/admin/pricing', {
    cookie: admin.cookie,
    body: { starter: { amountCents: 50, checksLimit: 1200 }, growth: { amountCents: 14900, checksLimit: 5000 } },
  });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Starter price/);

  // A no-change save provisions the missing Stripe prices for both plans
  // instead of reporting "No changes to save."
  r = await call('POST', '/api/admin/pricing', {
    cookie: admin.cookie,
    body: { starter: { amountCents: 4900, checksLimit: 1000 }, growth: { amountCents: 14900, checksLimit: 5000 } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.changed, []);
  assert.deepEqual(r.data.createdMissingStripePrices, ['starter', 'growth']);
  assert.ok(r.data.newStripePriceIds.starter);
  assert.ok(r.data.newStripePriceIds.growth);
  assert.equal(r.data.stripePriceIds.growth, r.data.newStripePriceIds.growth,
    'admin read-back shows the provisioned Growth price');

  // Save new Starter pricing. Growth unchanged and already provisioned.
  r = await call('POST', '/api/admin/pricing', {
    cookie: admin.cookie,
    body: { starter: { amountCents: 5900, checksLimit: 1200 }, growth: { amountCents: 14900, checksLimit: 5000 } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.changed, ['starter']);
  assert.deepEqual(r.data.createdMissingStripePrices, [],
    'Growth already has a usable price, so nothing extra is created');
  assert.equal(r.data.pricing.starter.amountCents, 5900);
  assert.equal(r.data.updatedUsers.starter, 1, 'existing customer raised to the new checks');
  const newPriceId = r.data.newStripePriceIds.starter;
  assert.ok(newPriceId);
  const priceCreate = mock.calls.find((c) => c.method === 'POST' && c.path === '/v1/prices' &&
    c.params.unit_amount === '5900');
  assert.equal(priceCreate.params.unit_amount, '5900');
  assert.equal(priceCreate.params['recurring[interval]'], 'month');

  // Public pricing moved; the existing member got the higher checks.
  r = await call('GET', '/api/pricing');
  assert.equal(r.data.pricing.starter.amountCents, 5900);
  assert.equal(r.data.pricing.starter.checksLimit, 1200);
  r = await call('GET', '/api/dashboard', { cookie: member.cookie });
  assert.equal(r.data.user.checksLimit, 1200, 'existing Starter customer raised to the new checks');
  assert.equal(r.data.pricing.starter.amountCents, 5900, 'dashboard carries live pricing');

  // A free user checking out Starter gets the new Stripe price.
  r = await call('POST', '/api/billing/checkout', {
    cookie: free.cookie, body: { plan: 'starter' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const checkout = mock.calls.find((c) => c.path === '/v1/checkout/sessions');
  assert.equal(checkout.params['line_items[0][price]'], newPriceId);

  // Admin pricing read-back shows the live Stripe price ID.
  r = await call('GET', '/api/admin/pricing', { cookie: admin.cookie });
  assert.equal(r.data.stripePriceIds.starter, newPriceId);
  assert.equal(r.data.billingConfigured, true);
  assert.equal(r.data.envOverrides.starter, false);

  // Webhook for a subscription on a replaced price still resolves the plan
  // (metadata carries no plan, so the price history has to do it). First
  // save again to replace the price, then fire the webhook with the old ID.
  r = await call('POST', '/api/admin/pricing', {
    cookie: admin.cookie,
    body: { starter: { amountCents: 6900, checksLimit: 1500 }, growth: { amountCents: 14900, checksLimit: 5000 } },
  });
  assert.equal(r.status, 200);
  const event = JSON.stringify({
    type: 'customer.subscription.updated',
    data: { object: {
      id: 'sub_mock', status: 'active', customer: 'cus_mock',
      metadata: { user_id: String(member.data.user.id) },
      items: { data: [{ price: { id: newPriceId } }] },
    } },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', 'whsec_mock')
    .update(ts + '.' + event).digest('hex');
  r = await call('POST', '/api/stripe/webhook', {
    raw: event,
    headers: { 'stripe-signature': 't=' + ts + ',v1=' + sig },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('GET', '/api/dashboard', { cookie: member.cookie });
  assert.equal(r.data.user.plan, 'starter');
  assert.equal(r.data.user.checksLimit, 1500,
    'second checks rise raised the member, webhook on replaced price does not cut it');

  // A subscription on a price whose metadata carries its checks limit
  // gets exactly that limit (the deal attached to that price), even
  // though live Starter pricing has since moved to 1500.
  const event2 = JSON.stringify({
    type: 'customer.subscription.updated',
    data: { object: {
      id: 'sub_mock', status: 'active', customer: 'cus_mock',
      metadata: { user_id: String(member.data.user.id) },
      items: { data: [{ price: { id: newPriceId, metadata: { plan: 'starter', checks_limit: '1200' } } }] },
    } },
  });
  const ts2 = Math.floor(Date.now() / 1000);
  const sig2 = crypto.createHmac('sha256', 'whsec_mock')
    .update(ts2 + '.' + event2).digest('hex');
  r = await call('POST', '/api/stripe/webhook', {
    raw: event2,
    headers: { 'stripe-signature': 't=' + ts2 + ',v1=' + sig2 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('GET', '/api/dashboard', { cookie: member.cookie });
  assert.equal(r.data.user.checksLimit, 1500,
    'subscribed price metadata below current limit never cuts checks');
});


test('updatePricing: price drop migrates existing subs down, checks cut never cuts', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  const users = [{ plan: 'starter', checks_limit: 1000 }];
  const store = fakeStore(users);
  await store.setSetting('stripe_price_starter', 'price_old_starter');
  mock.prices.set('price_old_starter', {
    id: 'price_old_starter', active: true, unit_amount: 4900,
    currency: 'usd', recurring: { interval: 'month' },
    metadata: { plan: 'starter', checks_limit: '1000' },
  });
  // Three subs across two mock pages: one on the old price, one already
  // cheaper than the new price, one canceled.
  mock.state.subscriptions = [
    { id: 'sub_old', status: 'active', items: { data: [{ id: 'si_1', price: mock.prices.get('price_old_starter') }] } },
    { id: 'sub_cheap', status: 'active', items: { data: [{ id: 'si_2', price: { id: 'price_cheap', unit_amount: 2900, metadata: { plan: 'starter' } } }] } },
    { id: 'sub_gone', status: 'canceled', items: { data: [{ id: 'si_3', price: mock.prices.get('price_old_starter') }] } },
  ];
  const result = await stripe.updatePricing(store, {
    starter: { amountCents: 3900, checksLimit: 800 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  });
  assert.equal(result.migratedSubscriptions.starter, 1, 'only the dearer active sub moved');
  assert.equal(mock.state.subscriptions[0].items.data[0].price.id, result.stripePriceIds.starter);
  assert.equal(mock.state.subscriptions[1].items.data[0].price.id, 'price_cheap',
    'already-cheaper subscriber is never moved up');
  assert.equal(users[0].checks_limit, 1000, 'checks cut does not cut existing subscribers');
  assert.equal(result.updatedUsers.starter, 0);
  const update = mock.calls.find((c) => c.method === 'POST' && c.path === '/v1/subscriptions/sub_old');
  assert.equal(update.params['items[0][id]'], 'si_1');
  assert.equal(update.params['items[0][price]'], result.stripePriceIds.starter);
  assert.equal(update.params.proration_behavior, 'none', 'lower price from next renewal');
});

test('updatePricing: historical dearer price migrates even when live price rises', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  const store = fakeStore([{ plan: 'starter', checks_limit: 1000 }]);
  mock.state.subscriptions = [
    { id: 'sub_hist', status: 'trialing', items: { data: [{ id: 'si_h', price: { id: 'price_hist', unit_amount: 6900, metadata: { plan: 'starter', checks_limit: '1000' } } }] } },
  ];
  const result = await stripe.updatePricing(store, {
    starter: { amountCents: 5900, checksLimit: 1200 },
    growth: { amountCents: 14900, checksLimit: 5000 },
  });
  assert.equal(result.migratedSubscriptions.starter, 1,
    'subscriber paying 6900 moves down to 5900 even though live rose from 4900');
  assert.equal(store.users[0].checks_limit, 1200);
});

test('updatePricing: subscription migration failure saves no settings', async (t) => {
  const mock = await startStripeMock();
  withStripeEnv(t, mock);
  mock.state.failSubscriptionUpdate = true;
  const store = fakeStore([{ plan: 'starter', checks_limit: 1000 }]);
  await store.setSetting('stripe_price_starter', 'price_old_starter');
  mock.prices.set('price_old_starter', {
    id: 'price_old_starter', active: true, unit_amount: 4900,
    currency: 'usd', recurring: { interval: 'month' }, metadata: { plan: 'starter' },
  });
  mock.state.subscriptions = [
    { id: 'sub_old', status: 'active', items: { data: [{ id: 'si_1', price: mock.prices.get('price_old_starter') }] } },
  ];
  await assert.rejects(
    stripe.updatePricing(store, {
      starter: { amountCents: 3900, checksLimit: 1200 },
      growth: { amountCents: 14900, checksLimit: 5000 },
    }),
    /Subscription update declined by mock/);
  assert.equal(await store.getSetting('pricing_starter_amount_cents'), null,
    'settings untouched, so retrying the save retries the migration');
  assert.equal(store.users[0].checks_limit, 1000, 'checks not raised before migration succeeds');
});
