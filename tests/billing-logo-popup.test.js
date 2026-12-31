// Billing overview, company logo, company popup, sidebar search
// removal, collapse icon left (Dec 31 2026).
// Run: node --test tests/billing-logo-popup.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const companyLogo = require('../lib/company-logo');
const stripe = require('../lib/stripe');
const { enableAuthenticator } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const dash = fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
const PNG_2X2 = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGOQz4/' +
  '+D8IMMAYAP5oHoVPojdEAAAAASUVORK5CYII=';
const PNG_4X2 = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAEUlEQVR4nGOQz4/' +
  '+j4wZ0AUA+TIPQf5MYsEAAAAASUVORK5CYII=';

test('logo validation: raster only, magic, square, size caps', () => {
  const ok = companyLogo.parseCompanyLogo(PNG_2X2);
  assert.strictEqual(ok.contentType, 'image/png');
  assert.strictEqual(ok.width, 2);
  assert.throws(() => companyLogo.parseCompanyLogo(
    'data:image/svg+xml;base64,' +
    Buffer.from('<svg onload="alert(1)"></svg>').toString('base64')),
  /SVG is not accepted/);
  assert.throws(() => companyLogo.parseCompanyLogo(
    PNG_2X2.replace('image/png', 'image/jpeg')), /not a JPG/);
  assert.throws(() => companyLogo.parseCompanyLogo(PNG_4X2),
    /square logo/);
  assert.throws(() => companyLogo.parseCompanyLogo('not a data url'),
    /PNG, JPG, or WebP/);
  assert.throws(() => companyLogo.parseCompanyLogo(
    'data:image/png;base64,' + 'A'.repeat(400000)), /too large/);
  // WebP VP8L header: 100x100.
  const webp = Buffer.alloc(25);
  webp.write('RIFF', 0, 'ascii');
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8L', 12, 'ascii');
  webp[20] = 0x2f;
  webp.writeUInt32LE(99 | (99 << 14), 21);
  const parsedWebp = companyLogo.parseCompanyLogo(
    'data:image/webp;base64,' + webp.toString('base64'));
  assert.strictEqual(parsedWebp.width, 100);
  assert.strictEqual(companyLogo.decodeCompanyLogo('junk'), null);
  assert.ok(companyLogo.companyLogoVersion(PNG_2X2));
  assert.strictEqual(companyLogo.companyLogoVersion(null), null);
});

test('stripe billing mapping: next charge, card, invoice links', () => {
  const sub = stripe.mapSubscriptionBilling({
    status: 'active',
    current_period_end: 1798761600,
    cancel_at_period_end: false,
    currency: 'usd',
    items: { data: [{ quantity: 1, price: {
      unit_amount: 12900, currency: 'usd' } }] },
    default_payment_method: { card: {
      brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } },
  });
  assert.strictEqual(sub.nextBilling.amountCents, 12900);
  assert.strictEqual(sub.paymentMethod.brand, 'visa');
  assert.strictEqual(sub.paymentMethod.last4, '4242');
  const cancelling = stripe.mapSubscriptionBilling({
    status: 'active', current_period_end: 1798761600,
    cancel_at_period_end: true,
    items: { data: [{ price: { unit_amount: 4900 } }] },
  });
  assert.strictEqual(cancelling.nextBilling, null);
  assert.strictEqual(cancelling.cancelAtPeriodEnd, true);
  const invoice = stripe.mapInvoice({
    id: 'in_1', number: 'INV-1', created: 1798761600,
    amount_paid: 12900, amount_due: 0, total: 12900,
    currency: 'usd', status: 'paid',
    hosted_invoice_url: 'https://invoice.stripe.com/i/abc',
    invoice_pdf: 'javascript:alert(1)',
  });
  assert.strictEqual(invoice.hostedInvoiceUrl,
    'https://invoice.stripe.com/i/abc');
  assert.strictEqual(invoice.invoicePdfUrl, null, 'non-Stripe link dropped');
});

test('company popup, logo UI, billing UI, no sidebar search', () => {
  const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
    dash.indexOf('</nav>'));
  assert.ok(!sidebar.includes('side-search'));
  assert.ok(dash.includes('id="history-q" type="search"'),
    'History search remains');
  // Popup: header, options in order, log out last.
  assert.ok(sidebar.includes('id="company-menu" role="menu"'));
  assert.ok(sidebar.includes('id="company-menu-name"'));
  assert.ok(sidebar.includes('id="company-menu-email"'));
  const popup = sidebar.slice(sidebar.indexOf('id="company-menu"'));
  const order = ['data-nav="settings"', 'data-nav="account"',
    'data-nav="billing"', 'id="admin-menu-item"', 'id="theme-toggle"',
    'id="logout"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(popup.indexOf(order[i - 1]) < popup.indexOf(order[i]),
      order[i]);
  }
  assert.ok(sidebar.includes('aria-haspopup="menu"'));
  assert.ok(sidebar.includes('class="side-company-gear"'),
    'gear affordance kept');
  assert.ok(dash.includes('closeCompanyMenu(true)'), 'Esc refocuses');
  assert.ok(dash.includes('e.key === "ArrowDown"'), 'keyboard menu');
  assert.ok(dash.includes('companyMenu.contains(e.target)'),
    'outside click closes');
  assert.ok(dash.includes('html.sidebar-collapsed .company-menu'),
    'collapsed popup positioned');
  // Admin moved into the popup (Dec 31 2026), admins only; solid
  // popup background kept. Mobile drawer shares the same popup.
  assert.ok(!dash.includes('id="admin-link"'), 'no header Admin');
  assert.ok(!dash.includes('id="admin-nav"'), 'no sidebar Admin');
  assert.ok(popup.includes(
    '<a class="company-menu-item" role="menuitem" href="/admin" ' +
    'id="admin-menu-item" style="display:none">'),
    'Admin popup link hidden by default');
  assert.ok(dash.includes(
    'if (u.isAdmin) { $("admin-menu-item").style.display = ""; }'),
    'Admin shown only for site admins');
  assert.ok(dash.includes('visibleCompanyMenuItems'),
    'keyboard menu skips hidden Admin item');
  assert.ok(dash.includes('.company-menu{position:fixed') &&
    dash.includes('background:var(--card);opacity:1'),
    'solid popup background kept');
  // Logo upload spot in Profile, preview, replace, remove.
  for (const id of ['logo-preview', 'logo-upload-btn', 'logo-remove-btn',
    'logo-file']) {
    assert.ok(dash.includes('id="' + id + '"'), id);
  }
  // Replace/Remove live under Edit profile: hidden read-only,
  // shown only while editing, never for members.
  assert.ok(dash.includes(
    'class="logo-actions" id="logo-actions" style="display:none"'),
    'logo buttons hidden until editing');
  assert.ok(dash.includes('logoCanEdit && profileEditing'),
    'logo buttons gated on edit mode and role');
  assert.ok(dash.includes('logoCanEdit = canEdit;'),
    'member view-only kept');
  // Format note also lives under Edit profile only (Dec 31 2026):
  // hidden in markup, shown while editing, hidden again after.
  assert.ok(dash.includes(
    'class="logo-note" id="logo-note" style="display:none"'),
    'logo note hidden until editing');
  assert.ok(dash.includes(
    '$("logo-note").style.display = profileEditing ? "" : "none";'),
    'logo note gated on edit mode');
  // Label is just the customer's company name, e.g. "Nautilus",
  // falling back to "Company" when blank. Updates live while
  // typing the company name and restores on Cancel.
  assert.ok(dash.includes('<label id="logo-label">Company</label>'));
  assert.ok(dash.includes(
    '$("logo-label").textContent = name || "Company";'),
    'dynamic company label with fallback');
  assert.ok(dash.includes('syncLogoLabel(u.company);'),
    'label set from saved company');
  assert.ok(dash.includes('syncLogoLabel(this.value);'),
    'label updates while typing');
  assert.ok(dash.includes('syncLogoLabel(savedProfile.company);'),
    'label restored on cancel');
  assert.ok(dash.includes('accept="image/png,image/jpeg,image/webp"'));
  assert.ok(dash.includes('Math.min(256, side)'), 'client resize cap');
  assert.ok(dash.includes('"/api/account/company-logo"'));
  assert.ok(dash.includes('u.companyLogoUrl'), 'logo replaces tile');
  // Billing panel.
  for (const id of ['billing-rows', 'billing-invoices',
    'billing-invoice-list']) {
    assert.ok(dash.includes('id="' + id + '"'), id);
  }
  assert.ok(dash.includes('"/api/billing/overview"'));
  assert.ok(dash.includes('Next billing'));
  assert.ok(dash.includes('Payment method'));
  assert.ok(dash.includes('No invoices yet. Free plan, nothing to pay.'));
  // Collapse icon left on both pages.
  for (const src of [dash, admin]) {
    assert.ok(src.includes(
      '.sidebar-collapse{min-height:32px;justify-content:flex-start'));
  }
  assert.ok(!dash.includes('—'), 'no em dash');
});

function startStripeMock() {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/v1/subscriptions/')) {
      const scale = url.pathname.includes('sub_scale');
      return json(200, {
        id: url.pathname.split('/').pop(),
        status: 'active',
        current_period_end: 1798761600,
        cancel_at_period_end: false,
        currency: 'usd',
        items: { data: [{ quantity: 1, price: {
          unit_amount: scale ? 49900 : 12900, currency: 'usd' } }] },
        default_payment_method: { card: {
          brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } },
      });
    }
    if (url.pathname === '/v1/invoices') {
      if (url.searchParams.get('customer') === 'cus_bad') {
        return json(500, { error: { message: 'stripe down' } });
      }
      return json(200, { data: [
        { id: 'in_2', number: 'INV-2', created: 1796083200,
          amount_paid: 12900, amount_due: 0, total: 12900,
          currency: 'usd', status: 'paid',
          hosted_invoice_url: 'https://invoice.stripe.com/i/two',
          invoice_pdf: 'https://pay.stripe.com/invoice/two/pdf' },
        { id: 'in_1', number: 'INV-1', created: 1793404800,
          amount_paid: 0, amount_due: 12900, total: 12900,
          currency: 'usd', status: 'open',
          hosted_invoice_url: 'https://invoice.stripe.com/i/one',
          invoice_pdf: null },
      ] });
    }
    if (url.pathname.startsWith('/v1/customers/')) {
      return json(200, { id: url.pathname.split('/').pop(),
        invoice_settings: { default_payment_method: null } });
    }
    if (url.pathname === '/v1/payment_methods') {
      return json(200, { data: [] });
    }
    return json(404, { error: { message: 'mock unhandled ' + req.url } });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, calls,
      base: 'http://127.0.0.1:' + server.address().port,
    }));
  });
}

test('billing overview and logo end to end', async (t) => {
  const stripeMock = await startStripeMock();
  t.after(() => stripeMock.server.close());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-billing-'));
  const passwordHash = await auth.hashPassword('password123');
  const now = new Date().toISOString();
  const mkUser = (id, email, name, extra = {}) => ({
    id, email, password_hash: passwordHash, name, company: 'Example Co',
    plan: 'free', checks_limit: 20, is_suspended: false,
    email_verified_at: now, created_at: now, ...extra,
  });
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    unlocks: [], waitlist: [], sessions: [], checks: [],
    checkFeedback: [], userCheckFeedback: [], apiKeys: [],
    gorgiasConnections: [], emailLogs: [], totpChallenges: [],
    demoCapHits: [], notificationEvents: [], teamInvites: [], settings: {},
    users: [
      mkUser('owner-1', 'owner@example.com', 'Olivia Owner', {
        plan: 'growth', checks_limit: 5000,
        stripe_customer_id: 'cus_owner',
        stripe_subscription_id: 'sub_owner',
        subscription_status: 'active',
      }),
      mkUser('admin-1', 'teamadmin@example.com', 'Team Admin', {
        team_owner_id: 'owner-1', team_role: 'admin',
      }),
      mkUser('member-1', 'member@example.com', 'Team Member', {
        team_owner_id: 'owner-1', team_role: 'member',
      }),
      mkUser('free-1', 'free@example.com', 'Fred Free'),
      mkUser('scale-1', 'scale@example.com', 'Scale Customer', {
        plan: 'scale', checks_limit: 20000,
        scale_amount_cents: 49900, scale_checks_limit: 20000,
        scale_status: 'active',
        stripe_customer_id: 'cus_scale',
        stripe_subscription_id: 'sub_scale',
        subscription_status: 'active',
      }),
      mkUser('bad-1', 'bad@example.com', 'Bad Stripe', {
        plan: 'starter', checks_limit: 1000,
        stripe_customer_id: 'cus_bad',
        stripe_subscription_id: 'sub_bad',
        subscription_status: 'active',
      }),
    ],
  }));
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
      ADMIN_EMAILS: 'siteadmin@example.com',
      EMAIL_PROVIDER: 'none',
      STRIPE_API_BASE: stripeMock.base,
      STRIPE_SECRET_KEY: 'sk_test_mock',
      STRIPE_PRICE_STARTER: '',
      STRIPE_PRICE_GROWTH: '',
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
      cookie: setCookie.split(';')[0] || cookie,
      headers: res.headers,
    };
  };
  const login = async (email) => {
    const r = await call('POST', '/api/auth/login', {
      body: { email, password: 'password123' },
    });
    assert.strictEqual(r.status, 200, email);
    await enableAuthenticator(call, r.cookie, email);
    return r.cookie;
  };
  const owner = await login('owner@example.com');
  const teamAdmin = await login('teamadmin@example.com');
  const member = await login('member@example.com');
  const free = await login('free@example.com');
  const scale = await login('scale@example.com');
  const bad = await login('bad@example.com');

  // Billing auth and mapping.
  assert.strictEqual(
    (await call('GET', '/api/billing/overview')).status, 401);
  const memberBilling = await call('GET', '/api/billing/overview',
    { cookie: member });
  assert.strictEqual(memberBilling.status, 403);
  assert.strictEqual(memberBilling.data.code, 'billing_locked');
  const ownerBilling = await call('GET', '/api/billing/overview',
    { cookie: owner });
  assert.strictEqual(ownerBilling.status, 200);
  const b = ownerBilling.data.billing;
  assert.strictEqual(b.planName, 'Growth');
  assert.strictEqual(b.amountCents, 12900, 'subscribed amount wins');
  assert.strictEqual(b.checksLimit, 5000);
  assert.strictEqual(b.nextBilling.amountCents, 12900);
  assert.ok(b.nextBilling.date);
  assert.strictEqual(b.paymentMethod.brand, 'visa');
  assert.strictEqual(b.paymentMethod.last4, '4242');
  assert.strictEqual(b.invoices.length, 2);
  assert.strictEqual(b.invoices[0].number, 'INV-2');
  assert.strictEqual(b.invoices[0].status, 'paid');
  assert.ok(b.invoices[0].hostedInvoiceUrl.includes('stripe.com'));
  assert.ok(b.invoices[0].invoicePdfUrl.includes('stripe.com'));
  assert.strictEqual(b.canManageBilling, true);
  assert.strictEqual(b.stripeError, null);
  // Cached: a second load makes no new Stripe calls.
  const callCount = stripeMock.calls.length;
  await call('GET', '/api/billing/overview', { cookie: owner });
  assert.strictEqual(stripeMock.calls.length, callCount, 'cached 60s');
  const adminBilling = await call('GET', '/api/billing/overview',
    { cookie: teamAdmin });
  assert.strictEqual(adminBilling.status, 200, 'admin can view');
  assert.strictEqual(adminBilling.data.billing.canManageBilling, false);
  // Free: plain empty state, no Stripe call needed.
  const freeBilling = await call('GET', '/api/billing/overview',
    { cookie: free });
  assert.strictEqual(freeBilling.data.billing.plan, 'free');
  assert.deepStrictEqual(freeBilling.data.billing.invoices, []);
  assert.strictEqual(freeBilling.data.billing.nextBilling, null);
  // Scale custom terms.
  const scaleBilling = await call('GET', '/api/billing/overview',
    { cookie: scale });
  assert.strictEqual(scaleBilling.data.billing.planName, 'Scale');
  assert.strictEqual(scaleBilling.data.billing.amountCents, 49900);
  assert.strictEqual(scaleBilling.data.billing.checksLimit, 20000);
  // Stripe failure: plain fallback, page still works.
  const badBilling = await call('GET', '/api/billing/overview',
    { cookie: bad });
  assert.strictEqual(badBilling.status, 200);
  assert.match(badBilling.data.billing.stripeError,
    /Could not load invoices from Stripe/);
  assert.strictEqual(badBilling.data.billing.canManageBilling, true);

  // Logo permissions and lifecycle.
  assert.strictEqual((await call('POST', '/api/account/company-logo',
    { cookie: member, body: { image: PNG_2X2 } })).status, 403);
  assert.strictEqual((await call('POST', '/api/account/company-logo',
    { cookie: owner, body: { image: PNG_4X2 } })).status, 400);
  const uploaded = await call('POST', '/api/account/company-logo',
    { cookie: teamAdmin, body: { image: PNG_2X2 } });
  assert.strictEqual(uploaded.status, 200, 'admin uploads for the team');
  assert.ok(uploaded.data.user.companyLogoUrl.includes(
    '/api/account/company-logo?v='));
  // Owner and member both see the owner logo.
  for (const cookie of [owner, member]) {
    const dashRes = await call('GET', '/api/dashboard', { cookie });
    assert.ok(dashRes.data.user.companyLogoUrl, 'logo url in dashboard');
    const img = await fetch(base + dashRes.data.user.companyLogoUrl,
      { headers: { Cookie: cookie } });
    assert.strictEqual(img.status, 200);
    assert.strictEqual(img.headers.get('content-type'), 'image/png');
    assert.ok((await img.arrayBuffer()).byteLength > 0);
  }
  assert.strictEqual((await call('DELETE', '/api/account/company-logo',
    { cookie: member, body: {} })).status, 403);
  const removed = await call('DELETE', '/api/account/company-logo',
    { cookie: owner, body: {} });
  assert.strictEqual(removed.status, 200);
  assert.strictEqual(removed.data.user.companyLogoUrl, null);
  const gone = await fetch(base + '/api/account/company-logo',
    { headers: { Cookie: owner } });
  assert.strictEqual(gone.status, 404, 'initials fallback after remove');
});
