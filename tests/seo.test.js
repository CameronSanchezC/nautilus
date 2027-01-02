// Technical SEO tests: crawl files, canonical/OG/schema heads,
// noindex controls, canonical URL shape, gzip, and HEAD.
// Run: node --test tests/seo.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const read = (name) =>
  fs.readFileSync(path.join(root, 'public', name), 'utf8');

const PUBLIC_PAGES = {
  'index.html': 'https://nautiluscx.com/',
  'plans.html': 'https://nautiluscx.com/plans',
  'estimator.html': 'https://nautiluscx.com/estimator',
  'about.html': 'https://nautiluscx.com/about',
  'privacy.html': 'https://nautiluscx.com/privacy',
  'terms.html': 'https://nautiluscx.com/terms',
  'refunds.html': 'https://nautiluscx.com/refunds',
};

test('public pages carry canonical, robots, OG, and Twitter heads', () => {
  for (const [file, canonical] of Object.entries(PUBLIC_PAGES)) {
    const html = read(file);
    assert.ok(html.includes(
      '<link rel="canonical" href="' + canonical + '">'), file);
    assert.ok(html.includes(
      '<meta name="robots" content="index, follow'), file);
    assert.ok(html.includes(
      '<meta property="og:url" content="' + canonical + '">'), file);
    assert.ok(html.includes(
      '<meta property="og:image" ' +
      'content="https://nautiluscx.com/assets/og-image.jpg">'), file);
    assert.ok(html.includes(
      '<meta name="twitter:card" content="summary_large_image">'), file);
    const desc = html.match(
      /<meta name="description" content="([^"]*)">/)[1];
    assert.ok(desc.length >= 40 && desc.length <= 160,
      file + ' description length ' + desc.length);
    // Exactly one canonical and one description per page.
    assert.strictEqual(
      html.split('rel="canonical"').length - 1, 1, file);
    assert.strictEqual(
      html.split('name="description"').length - 1, 1, file);
  }
  assert.ok(fs.existsSync(
    path.join(root, 'public', 'assets', 'og-image.jpg')));
});

test('structured data parses and matches published facts', () => {
  const schemas = [...read('index.html').matchAll(
    /<script type="application\/ld\+json">\s*(\{[\s\S]*?\})\s*<\/script>/g)]
    .map((m) => JSON.parse(m[1]));
  assert.strictEqual(schemas.length, 1);
  const types = schemas[0]['@graph'].map((node) => node['@type']);
  assert.deepStrictEqual(types, [
    'Organization', 'WebSite', 'SoftwareApplication', 'FAQPage',
  ]);
  const app = schemas[0]['@graph']
    .find((node) => node['@type'] === 'SoftwareApplication');
  assert.deepStrictEqual(
    app.offers.map((offer) => [offer.name, offer.price]),
    [['Free', '0'], ['Starter', '49'], ['Growth', '149']]);
  const faq = schemas[0]['@graph']
    .find((node) => node['@type'] === 'FAQPage');
  assert.strictEqual(faq.mainEntity.length, 8);
  // Schema answers mirror the visible FAQ, never invent claims.
  const html = read('index.html');
  for (const item of faq.mainEntity) {
    assert.ok(html.includes(item.name.replace(/'/g, '&rsquo;')) ||
      html.includes(item.name), item.name);
  }
  for (const file of ['about.html', 'plans.html']) {
    const crumbs = [...read(file).matchAll(
      /<script type="application\/ld\+json">\s*(\{[\s\S]*?\})\s*<\/script>/g)]
      .map((m) => JSON.parse(m[1]));
    assert.strictEqual(crumbs[0]['@type'], 'BreadcrumbList', file);
  }
});

// Raw http so tests can send Host and Accept-Encoding headers.
function call(port, method, p, { host, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: p,
      headers: { ...(host ? { Host: host } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function boot(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-seo-'));
  const port = 33000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port),
      DATA_DIR: dataDir, DATABASE_URL: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      OPENAI_API_KEY: '', ADMIN_EMAILS: 'admin@example.com',
      APP_SUBDOMAIN_LIVE: '',
      APP_URL: 'https://nautiluscx.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    app.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await call(port, 'GET', '/api/health')).status === 200) break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return port;
}

test('robots, sitemap, noindex, redirects, gzip, and HEAD', async (t) => {
  const port = await boot(t);

  const robots = await call(port, 'GET', '/robots.txt',
    { host: 'nautiluscx.com' });
  assert.strictEqual(robots.status, 200);
  assert.match(robots.headers['content-type'], /text\/plain/);
  const robotsText = robots.body.toString('utf8');
  assert.ok(robotsText.includes('Allow: /'));
  assert.ok(robotsText.includes('Disallow: /api/'));
  assert.ok(robotsText.includes(
    'Sitemap: https://nautiluscx.com/sitemap.xml'));

  // The app host has nothing indexable.
  const appRobots = await call(port, 'GET', '/robots.txt',
    { host: 'app.nautiluscx.com' });
  assert.strictEqual(appRobots.body.toString('utf8'),
    'User-agent: *\nDisallow: /\n');

  const sitemap = await call(port, 'GET', '/sitemap.xml',
    { host: 'nautiluscx.com' });
  assert.strictEqual(sitemap.status, 200);
  assert.match(sitemap.headers['content-type'], /application\/xml/);
  const sitemapText = sitemap.body.toString('utf8');
  for (const url of Object.values(PUBLIC_PAGES)) {
    assert.ok(sitemapText.includes('<loc>' + url + '</loc>'), url);
  }
  for (const gone of ['/login', '/dashboard', '/admin', '/preview',
    '/compare', '/index.html']) {
    assert.ok(!sitemapText.includes(
      '<loc>https://nautiluscx.com' + gone + '</loc>'), gone);
  }
  assert.match(sitemapText, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);

  // Account and preview pages stay crawlable but noindex.
  for (const p of ['/login', '/signup', '/preview']) {
    const res = await call(port, 'GET', p, { host: 'nautiluscx.com' });
    assert.strictEqual(res.status, 200, p);
    assert.strictEqual(res.headers['x-robots-tag'],
      'noindex, nofollow', p);
  }
  // Public pages carry no noindex and a short shared cache.
  const plans = await call(port, 'GET', '/plans',
    { host: 'nautiluscx.com' });
  assert.strictEqual(plans.status, 200);
  assert.strictEqual(plans.headers['x-robots-tag'], undefined);
  assert.strictEqual(plans.headers['cache-control'],
    'public, max-age=300');

  // One canonical URL shape: trailing slash 301s to the clean path.
  const slash = await call(port, 'GET', '/plans/?ref=x',
    { host: 'nautiluscx.com' });
  assert.strictEqual(slash.status, 301);
  assert.strictEqual(slash.headers.location, '/plans?ref=x');

  // Gzip when the client accepts it, identity otherwise.
  const gz = await call(port, 'GET', '/', {
    host: 'nautiluscx.com',
    headers: { 'Accept-Encoding': 'gzip' },
  });
  assert.strictEqual(gz.headers['content-encoding'], 'gzip');
  assert.match(zlib.gunzipSync(gz.body).toString('utf8'), /Nautilus/);
  const plain = await call(port, 'GET', '/', { host: 'nautiluscx.com' });
  assert.strictEqual(plain.headers['content-encoding'], undefined);
  assert.ok(gz.body.length < plain.body.length / 2);

  // HEAD answers headers with no body.
  const head = await call(port, 'HEAD', '/about',
    { host: 'nautiluscx.com' });
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.body.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);
});
