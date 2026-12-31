// Pricing tier tests. Run: node --test tests/pricing.test.js
// Starter $49 / 1,000 checks, Growth $149 / 5,000 checks, Scale custom.
// Unbuilt features must be labelled coming soon, never sold as included.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('plan limits and prices', () => {
  const { PLANS } = require('../lib/stripe');
  assert.deepEqual(PLANS.free, { name: 'Free', checksLimit: 20, amountCents: 0 });
  assert.deepEqual(PLANS.starter, { name: 'Starter', checksLimit: 1000, amountCents: 4900 });
  assert.deepEqual(PLANS.growth, { name: 'Growth', checksLimit: 5000, amountCents: 14900 });
  assert.deepEqual(PLANS.scale,
    { name: 'Scale', checksLimit: null, amountCents: null, custom: true },
    'Scale is custom per customer, no global price, no self-serve checkout');
});

test('landing pricing cards: new limits, honest feature lists', () => {
  const html = read('public/index.html');
  // Defaults in the HTML; live values come from GET /api/pricing
  // (Admin > Pricing), covered in tests/admin-pricing.test.js.
  assert.ok(html.includes('>1,000</span> checks included'));
  assert.ok(html.includes('>5,000</span> checks included'));
  assert.ok(!html.includes('200 checks'), 'old Starter limit must be gone');
  for (const line of [
    'Verdict notes inside your Gorgias tickets',
    'Dashboard with your check history',
    'Email support',
    'Reply drafts you can send as is',
    'API for your own system',
    'Priority support',
  ]) assert.ok(html.includes(line), line);
  // Team seats are built, with per-plan limits on the cards.
  for (const line of ['3 team seats', '10 team seats', '25 team seats',
    '100 team seats']) {
    assert.ok(html.includes(line), line);
  }
  // Duplicate and web photo detection is built; unbuilt features carry a
  // coming soon label.
  assert.ok(!html.slice(html.indexOf('Duplicate and web photo detection'),
    html.indexOf('Duplicate and web photo detection') + 120).includes('Coming soon'));
  for (const line of ['Custom rules for your team']) {
    const at = html.indexOf(line);
    assert.ok(at > -1, line);
    assert.ok(html.slice(at, at + 120).includes('Coming soon'), line + ' labelled coming soon');
  }
});

test('no stale limits in dashboard, admin, terms, README', () => {
  for (const p of ['public/dashboard.html', 'public/admin.html', 'public/terms.html', 'README.md']) {
    const text = read(p);
    assert.ok(!/200 checks|starter 200/i.test(text), p);
    // Dashboard renders live pricing with numeric fallbacks; the rest
    // carry the formatted defaults.
    if (p === 'public/dashboard.html') {
      assert.ok(text.includes('checksLimit: 1000'), p);
      assert.ok(text.includes('checksLimit: 5000'), p);
    } else {
      assert.ok(text.includes('1,000'), p);
      assert.ok(text.includes('5,000'), p);
    }
    assert.ok(!text.includes('\u2014'), p + ' has no em dash');
  }
  assert.ok(!read('public/index.html').includes('\u2014'), 'landing has no em dash');
});

test('existing users keep plan, old standard limits move up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-pricing-'));
  const users = [
    { id: '1', email: 'a@x.co', plan: 'starter', checks_limit: 200 },
    { id: '2', email: 'b@x.co', plan: 'growth', checks_limit: 1000 },
    { id: '3', email: 'c@x.co', plan: 'free', checks_limit: 20 },
    { id: '4', email: 'd@x.co', plan: 'starter', checks_limit: 777 },
  ];
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users }));
  process.env.DATA_DIR = dir;
  delete process.env.DATABASE_URL;
  delete require.cache[require.resolve('../lib/store')];
  const { createStore } = require('../lib/store');
  const store = createStore();
  await store.init();
  const byId = Object.fromEntries(store.data.users.map((u) => [u.id, u]));
  assert.equal(byId['1'].checks_limit, 1000);
  assert.equal(byId['1'].plan, 'starter');
  assert.equal(byId['2'].checks_limit, 5000);
  assert.equal(byId['2'].plan, 'growth');
  assert.equal(byId['3'].checks_limit, 20);
  assert.equal(byId['4'].checks_limit, 777, 'custom limit left alone');
  // Persisted, and a second init changes nothing.
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
  assert.equal(saved.users[0].checks_limit, 1000);
  await store.init();
  assert.equal(store.data.users[0].checks_limit, 1000);
  fs.rmSync(dir, { recursive: true, force: true });
});
