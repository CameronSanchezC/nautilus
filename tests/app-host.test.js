// App subdomain tests: nautiluscx.com is marketing,
// app.nautiluscx.com is login/dashboard/admin.
// Run: node --test tests/app-host.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');

// Raw http so tests can send arbitrary Host headers (fetch forbids it).
function call(port, method, p, { host, cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port, method, path: p,
      headers: {
        ...(host ? { Host: host } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(data || undefined);
  });
}

async function boot(t, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-app-host-'));
  const port = 31000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port),
      DATA_DIR: dataDir, DATABASE_URL: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret', OPENAI_API_KEY: '',
      ADMIN_EMAILS: 'admin@example.com', APP_URL: 'https://nautiluscx.com',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await call(port, 'GET', '/api/health')).status === 200) break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return port;
}

async function signup(port, host, email) {
  const res = await call(port, 'POST', '/api/auth/signup', {
    host, body: { email, password: 'password123', name: 'Test', company: 'Co' },
  });
  assert.strictEqual(res.status, 201, email + ' on ' + host);
  const setCookie = [].concat(res.headers['set-cookie'] || []).join('\n');
  // Host-only cookie: no Domain, so it never leaks to marketing.
  assert.doesNotMatch(setCookie, /Domain=/i);
  const cookie = setCookie.split(';')[0];
  const api = async (method, p, { cookie: c, body } = {}) => {
    const r = await call(port, method, p, { host, cookie: c, body });
    return {
      status: r.status,
      data: JSON.parse(r.text || '{}'),
      cookie: [].concat(r.headers['set-cookie'] || []).join(';').split(';')[0],
    };
  };
  await enableAuthenticator(api, cookie, email);
  return cookie;
}

test('live: marketing stays marketing, account pages move to app host', async (t) => {
  const port = await boot(t, { APP_SUBDOMAIN_LIVE: '1' });
  const M = 'nautiluscx.com';
  const A = 'app.nautiluscx.com';

  const health = JSON.parse((await call(port, 'GET', '/api/health', { host: M })).text);
  assert.strictEqual(health.appSubdomainLive, true);

  const customer = await signup(port, A, 'customer@example.com');
  const admin = await signup(port, A, 'admin@example.com');

  // Marketing home serves everyone, signed in or not: Cameron can
  // view the website while logged in on the app host.
  for (const cookie of [undefined, customer, admin]) {
    const res = await call(port, 'GET', '/', { host: M, cookie });
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /Nautilus/);
  }

  // Account pages on marketing redirect to the app host, query kept
  // (password reset / verify tokens survive the hop).
  for (const p of ['/login', '/signup', '/dashboard', '/admin',
    '/two-factor-setup',
    '/forgot-password', '/reset-password?token=abc', '/verify-email?token=xyz']) {
    const res = await call(port, 'GET', p, { host: M });
    assert.strictEqual(res.status, 302, p);
    assert.strictEqual(res.headers.location, 'https://app.nautiluscx.com' + p, p);
  }

  // App host root: anon to login, customer to dashboard, admin to admin.
  const anon = await call(port, 'GET', '/', { host: A });
  assert.strictEqual(anon.status, 302);
  assert.strictEqual(anon.headers.location, '/login');
  const cust = await call(port, 'GET', '/', { host: A, cookie: customer });
  assert.strictEqual(cust.headers.location, '/dashboard');
  const adm = await call(port, 'GET', '/preview', { host: A, cookie: admin });
  assert.strictEqual(adm.headers.location, '/admin');

  // App host serves the account pages; legal stays reachable on both.
  for (const p of ['/login', '/signup', '/dashboard', '/terms']) {
    const res = await call(port, 'GET', p, { host: A, cookie: customer });
    assert.strictEqual(res.status, 200, p);
  }
  const terms = await call(port, 'GET', '/terms', { host: M });
  assert.strictEqual(terms.status, 200);

  // www.app canonicalizes to the app host.
  const wwwApp = await call(port, 'GET', '/login', { host: 'www.app.nautiluscx.com' });
  assert.strictEqual(wwwApp.status, 301);
  assert.strictEqual(wwwApp.headers.location, 'https://app.nautiluscx.com/login');

  // APIs still answer on the marketing host (webhook/Gorgias origins).
  const pricing = await call(port, 'GET', '/api/pricing', { host: M });
  assert.strictEqual(pricing.status, 200);
});

test('not live yet: marketing login still works, app host already behaves', async (t) => {
  const port = await boot(t, { APP_SUBDOMAIN_LIVE: '0' });
  const M = 'nautiluscx.com';
  const A = 'app.nautiluscx.com';

  const health = JSON.parse((await call(port, 'GET', '/api/health', { host: M })).text);
  assert.strictEqual(health.appSubdomainLive, false);

  // No redirect to a host that may not resolve yet.
  const login = await call(port, 'GET', '/login', { host: M });
  assert.strictEqual(login.status, 200);

  // But the app host can be verified before the flip.
  const rootRes = await call(port, 'GET', '/', { host: A });
  assert.strictEqual(rootRes.status, 302);
  assert.strictEqual(rootRes.headers.location, '/login');
  const appLogin = await call(port, 'GET', '/login', { host: A });
  assert.strictEqual(appLogin.status, 200);
});
