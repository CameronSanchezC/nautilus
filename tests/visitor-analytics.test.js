// Privacy-friendly visitor analytics; chatbot removed.
// Run: node --test tests/visitor-analytics.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const visitor = require('../lib/visitor-analytics');
const { enableAuthenticator, fetchCall } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('visitor analytics hashes rotate daily and bots are excluded', () => {
  const base = {
    secret: 'test-secret', ip: '203.0.113.9',
    userAgent: 'Mozilla/5.0 Test Browser',
  };
  const day1 = visitor.visitorHash({ ...base, day: '2027-01-01' });
  const day1Again = visitor.visitorHash({ ...base, day: '2027-01-01' });
  const day2 = visitor.visitorHash({ ...base, day: '2027-01-02' });
  assert.strictEqual(day1, day1Again);
  assert.notStrictEqual(day1, day2);
  assert.match(day1, /^[a-f0-9]{64}$/);
  assert.ok(!day1.includes(base.ip));

  assert.strictEqual(visitor.shouldRecordLanding({
    method: 'GET', pathname: '/',
    headers: { 'user-agent': 'Mozilla/5.0 Test Browser' },
  }), true);
  for (const headers of [
    { 'user-agent': 'Googlebot/2.1' },
    { 'user-agent': 'Mozilla/5.0', dnt: '1' },
    { 'user-agent': 'Mozilla/5.0', 'sec-gpc': '1' },
    { 'user-agent': 'Mozilla/5.0', 'sec-purpose': 'prefetch' },
  ]) {
    assert.strictEqual(visitor.shouldRecordLanding({
      method: 'GET', pathname: '/', headers,
    }), false, JSON.stringify(headers));
  }
  assert.strictEqual(visitor.shouldRecordLanding({
    method: 'GET', pathname: '/preview',
    headers: { 'user-agent': 'Mozilla/5.0' },
  }), false);

  const summary = visitor.summarizeVisitorDays([
    { day: '2027-01-01', pageviews: 5, unique_visitors: 3 },
    { day: '2026-12-31', pageviews: 4, unique_visitors: 2 },
    { day: '2026-12-20', pageviews: 9, unique_visitors: 7 },
  ], '2027-01-01');
  assert.deepStrictEqual(summary.today,
    { pageviews: 5, uniqueVisitors: 3 });
  assert.deepStrictEqual(summary.last7Days,
    { pageviews: 9, uniqueVisitors: 5 });
  assert.deepStrictEqual(summary.last30Days,
    { pageviews: 18, uniqueVisitors: 12 });
  assert.strictEqual(summary.days.length, 30);
});

test('geo and referrer dimensions are aggregate-only and sanitized', () => {
  assert.strictEqual(visitor.countryFromHeaders(
    { 'cf-ipcountry': 'us' }), 'US');
  assert.strictEqual(visitor.countryFromHeaders(
    { 'cf-ipcountry': 'XX' }), 'unknown');
  assert.strictEqual(visitor.countryFromHeaders({}), 'unknown');
  assert.strictEqual(visitor.regionFromHeaders(
    { 'cf-region-code': 'CA' }), 'CA');
  assert.strictEqual(visitor.regionFromHeaders(
    { 'x-vercel-ip-country-region': 'England' }), 'England');
  assert.strictEqual(visitor.cityFromHeaders(
    { 'x-vercel-ip-city': 'Los%20Angeles' }), 'Los Angeles');
  assert.strictEqual(visitor.cityFromHeaders(
    { 'cf-ipcity': '<script>alert(1)</script>' }), 'unknown');
  assert.strictEqual(visitor.regionFromHeaders(
    { 'cf-region': 'x'.repeat(200) }).length <= 64, true);

  // Only the domain survives; path/query/fragment never do.
  assert.strictEqual(visitor.referrerDomainFromHeaders({
    referer: 'https://www.Google.com/search?q=secret+terms#frag',
    host: 'nautiluscx.com',
  }), 'google.com');
  assert.strictEqual(visitor.referrerDomainFromHeaders({
    referer: 'https://news.ycombinator.com/item?id=123',
    host: 'nautiluscx.com',
  }), 'news.ycombinator.com');
  for (const referer of [undefined, '', 'not a url',
    'https://nautiluscx.com/pricing',
    'https://app.nautiluscx.com/dashboard',
    'http://127.0.0.1:3000/x', 'http://localhost/x',
    'javascript:alert(1)']) {
    assert.strictEqual(visitor.referrerDomainFromHeaders(
      { referer, host: 'nautiluscx.com' }), 'direct', String(referer));
  }
  // A full URL can never be written as a stored referrer value.
  assert.strictEqual(visitor.cleanDimensionValue(
    'referrer', 'google.com/search?q=x'), 'direct');

  const dims = visitor.summarizeVisitorDimensions([
    { day: '2027-01-01', dimension: 'country', value: 'US',
      pageviews: 5, unique_visitors: 3 },
    { day: '2026-12-31', dimension: 'country', value: 'US',
      pageviews: 2, uniqueVisitors: 1 },
    { day: '2027-01-01', dimension: 'country', value: 'GB',
      pageviews: 1, uniqueVisitors: 1 },
    { day: '2026-11-01', dimension: 'country', value: 'FR',
      pageviews: 9, uniqueVisitors: 9 },
    { day: '2027-01-01', dimension: 'city', value: 'Los Angeles',
      pageviews: 4, uniqueVisitors: 2 },
    { day: '2027-01-01', dimension: 'referrer', value: 'google.com',
      pageviews: 3, uniqueVisitors: 2 },
    { day: '2027-01-01', dimension: 'referrer',
      value: 'evil.example/path?q=1', pageviews: 7, uniqueVisitors: 7 },
  ], '2027-01-01');
  assert.deepStrictEqual(dims.last30Days.countries, [
    { value: 'US', pageviews: 7, uniqueVisitors: 4 },
    { value: 'GB', pageviews: 1, uniqueVisitors: 1 },
  ]);
  assert.deepStrictEqual(dims.today.cities,
    [{ value: 'Los Angeles', pageviews: 4, uniqueVisitors: 2 }]);
  assert.deepStrictEqual(dims.last30Days.referrers, [
    { value: 'direct', pageviews: 7, uniqueVisitors: 7 },
    { value: 'google.com', pageviews: 3, uniqueVisitors: 2 },
  ]);
});

test('chatbot removed; admin analytics surfaces remain', () => {
  const index = read('public/index.html');
  assert.ok(!/chatbot|Nautilus assistant|\/api\/chat/i.test(index));
  assert.ok(!fs.existsSync(path.join(root, 'lib/chatbot.js')));
  const server = read('server.js');
  assert.ok(!/chatbot|handleChat/i.test(server));

  const admin = read('public/admin.html');
  for (const text of [
    'Landing visitors', 'analytics-visitors', 'renderVisitors',
    'Last 7 days', 'Last 30 days',
    'No IP addresses or visitor IDs stored',
    'Countries', 'States / regions', 'Cities', 'Referrers',
    'Direct / none',
  ]) assert.ok(admin.includes(text), text);
  // Landing visitors sits at the bottom of the Growth page, after every other card.
  const growth = admin.slice(admin.indexOf('data-section="analytics"'), admin.indexOf('data-section="customers"'));
  const visitorsAt = growth.indexOf('<h2>Landing visitors</h2>');
  assert.ok(visitorsAt > growth.indexOf('<h2>Plans</h2>'), 'Landing visitors after Plans');
  for (const heading of ['Last 30 days', 'How scans came out', 'Demo to paid', 'Top customers']) {
    assert.ok(visitorsAt > growth.indexOf(`<h2>${heading}</h2>`), `Landing visitors after ${heading}`);
  }

  const privacy = read('public/privacy.html');
  assert.match(privacy, /Landing visitor counts/);
  assert.doesNotMatch(privacy, /website chat|chat lead/i);
  assert.match(privacy, /No analytics cookie/);
  assert.match(privacy, /referring domain/);
  assert.match(privacy, /do not store your IP address/);
});

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => {
    try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); }
  });
});

test('landing counts work end to end and legacy leads are preserved', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-analytics-'));
  // Existing chatbot-sourced lead data must survive removal.
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    waitlist: [{ email: 'legacy@acme.example', name: 'Legacy Lead',
      company: 'Acme Co', teamSize: '', crm: '', source: 'chatbot',
      at: '2027-01-01T00:00:00.000Z' }],
  }));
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
      OPENAI_API_KEY: 'test-key',
      ADMIN_EMAILS: 'admin@example.com',
      EMAIL_PROVIDER: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (app.exitCode === null) app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  // Landing analytics: same browser twice = 2 pageviews, 1 unique;
  // a second browser = another unique. Bot, DNT, and preview do not count.
  const browserA = {
    'User-Agent': 'Mozilla/5.0 Browser A',
    'CF-IPCountry': 'US', 'CF-Region-Code': 'CA',
    'CF-IPCity': 'Los Angeles',
    Referer: 'https://www.google.com/search?q=secret+terms',
  };
  const browserB = {
    'User-Agent': 'Mozilla/5.0 Browser B',
    'CF-IPCountry': 'GB', 'CF-Region': 'England',
    'CF-IPCity': 'London',
    Referer: 'https://news.ycombinator.com/item?id=12345',
  };
  for (const headers of [browserA, browserA, browserB]) {
    const res = await fetch(base + '/', { headers });
    assert.strictEqual(res.status, 200);
    assert.doesNotMatch(await res.text(), /chatbot|Nautilus assistant/i);
  }
  for (const [apiPath, headers] of [
    ['/', { 'User-Agent': 'Googlebot/2.1' }],
    ['/', { ...browserA, DNT: '1' }],
    ['/preview', browserA],
    ['/?preview=1', browserA],
  ]) {
    const res = await fetch(base + apiPath, { headers });
    assert.strictEqual(res.status, 200, apiPath);
    await res.text();
  }

  const stored = JSON.parse(fs.readFileSync(
    path.join(dataDir, 'store.json'), 'utf8'));
  assert.strictEqual(stored.waitlist.length, 1);
  assert.strictEqual(stored.waitlist[0].email, 'legacy@acme.example');
  assert.strictEqual(stored.waitlist[0].source, 'chatbot');
  assert.strictEqual(stored.visitorDays.length, 1);
  assert.strictEqual(stored.visitorDays[0].pageviews, 3);
  assert.strictEqual(stored.visitorDays[0].uniqueVisitors, 2);
  assert.strictEqual(stored.visitorHashes.length, 2);
  const storedText = JSON.stringify(stored);
  assert.ok(!storedText.includes('127.0.0.1'), 'no raw IP stored');
  assert.ok(!storedText.includes('Browser A'), 'no raw UA stored');
  // Geo/referrer dimensions: separate daily aggregates only. The
  // repeat pageview adds views but not uniques; no path or query.
  assert.ok(!storedText.includes('secret'), 'no referrer query stored');
  assert.ok(!storedText.includes('/search'), 'no referrer path stored');
  assert.ok(!storedText.includes('item?id'), 'no referrer query stored');
  const dim = (dimension, value) => stored.visitorDimensions.find(
    (row) => row.dimension === dimension && row.value === value);
  assert.deepStrictEqual(
    { p: dim('country', 'US').pageviews,
      u: dim('country', 'US').uniqueVisitors }, { p: 2, u: 1 });
  assert.deepStrictEqual(
    { p: dim('country', 'GB').pageviews,
      u: dim('country', 'GB').uniqueVisitors }, { p: 1, u: 1 });
  assert.strictEqual(dim('region', 'CA').uniqueVisitors, 1);
  assert.strictEqual(dim('region', 'England').uniqueVisitors, 1);
  assert.strictEqual(dim('city', 'Los Angeles').pageviews, 2);
  assert.strictEqual(dim('city', 'London').uniqueVisitors, 1);
  assert.strictEqual(dim('referrer', 'google.com').pageviews, 2);
  assert.strictEqual(dim('referrer', 'google.com').uniqueVisitors, 1);
  assert.strictEqual(
    dim('referrer', 'news.ycombinator.com').uniqueVisitors, 1);

  // Admin overview exposes today / 7d / 30d visitor totals.
  const signup = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'admin@example.com', password: 'password123',
      name: 'Admin', company: 'Nautilus',
    }),
  });
  assert.strictEqual(signup.status, 201);
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  await enableAuthenticator(fetchCall(base), cookie, 'admin@example.com');
  const overviewRes = await fetch(base + '/api/admin/overview', {
    headers: { Cookie: cookie },
  });
  assert.strictEqual(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.deepStrictEqual(overview.analytics.visitors.today,
    { pageviews: 3, uniqueVisitors: 2 });
  assert.deepStrictEqual(overview.analytics.visitors.last7Days,
    { pageviews: 3, uniqueVisitors: 2 });
  assert.deepStrictEqual(overview.analytics.visitors.last30Days,
    { pageviews: 3, uniqueVisitors: 2 });
  assert.strictEqual(overview.analytics.visitors.days.length, 30);
  const dims = overview.analytics.visitors.dimensions.last30Days;
  assert.deepStrictEqual(dims.countries, [
    { value: 'US', pageviews: 2, uniqueVisitors: 1 },
    { value: 'GB', pageviews: 1, uniqueVisitors: 1 },
  ]);
  assert.ok(dims.regions.some((row) => row.value === 'CA'));
  assert.ok(dims.cities.some((row) => row.value === 'Los Angeles'));
  assert.ok(dims.referrers.some((row) => row.value === 'google.com'));
  assert.ok(!JSON.stringify(dims).includes('secret'));

});
