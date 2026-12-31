// Logged-in homepage tests: signed-in users never see the marketing
// site. Customers redirect to /dashboard, admins to /admin, anonymous
// visitors still get the marketing page.
// Run: node --test tests/logged-in-home.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');

async function signup(base, email) {
  const res = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name: 'Test', company: 'Co' }),
  });
  assert.strictEqual(res.status, 201, email);
  return res.headers.get('set-cookie').split(';')[0];
}

test('homepage redirects signed-in users, serves marketing to anonymous', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-home-'));
  const appPort = 29000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(appPort),
      DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: '',
      ADMIN_EMAILS: 'admin@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  // Anonymous: marketing page, uncacheable because it varies by cookie.
  const anon = await fetch(base + '/', { redirect: 'manual' });
  assert.strictEqual(anon.status, 200);
  assert.strictEqual(anon.headers.get('cache-control'), 'no-store');
  assert.strictEqual(anon.headers.get('vary'), 'Cookie');
  assert.match(await anon.text(), /Nautilus/);

  // A bogus session cookie is anonymous, not a redirect loop.
  const bogus = await fetch(base + '/', {
    redirect: 'manual', headers: { Cookie: 'nautilus_session=nope' },
  });
  assert.strictEqual(bogus.status, 200);
  await bogus.text();

  // Customer: / and /index.html both go to the dashboard.
  const customerCookie = await signup(base, 'customer@example.com');
  for (const p of ['/', '/index.html']) {
    const res = await fetch(base + p, {
      redirect: 'manual', headers: { Cookie: customerCookie },
    });
    assert.strictEqual(res.status, 302, p);
    assert.strictEqual(res.headers.get('location'), '/dashboard', p);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store', p);
    await res.text();
  }

  // Admin: / goes to the admin dashboard.
  const adminCookie = await signup(base, 'admin@example.com');
  const admin = await fetch(base + '/', {
    redirect: 'manual', headers: { Cookie: adminCookie },
  });
  assert.strictEqual(admin.status, 302);
  assert.strictEqual(admin.headers.get('location'), '/admin');
  await admin.text();

  // Legal pages stay reachable while signed in.
  const terms = await fetch(base + '/terms', {
    redirect: 'manual', headers: { Cookie: customerCookie },
  });
  assert.strictEqual(terms.status, 200);
  await terms.text();
});
