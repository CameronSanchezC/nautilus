// Sliding 30-day session tests: activity renews, inactivity expires,
// cookie carries Max-Age and Expires, www canonicalizes to the apex.
// Run: node --test tests/session.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const auth = require('../lib/auth');
const DAY = 24 * 60 * 60 * 1000;

test('session cookie: 30 days, HttpOnly, Lax, Max-Age and Expires agree', () => {
  assert.strictEqual(auth.SESSION_DAYS, 30);
  assert.strictEqual(auth.SESSION_RENEW_WHEN_DAYS_LEFT, 15);
  const req = { socket: {}, headers: { 'x-forwarded-proto': 'https' } };
  const cookie = auth.sessionCookie(req, 'tok');
  assert.match(cookie, /Max-Age=2592000/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  const expires = new Date(cookie.match(/Expires=([^;]+)/)[1]).getTime();
  assert.ok(Math.abs(expires - (Date.now() + 30 * DAY)) < 60 * 1000);
  const expiry = auth.sessionExpiry().getTime();
  assert.ok(Math.abs(expiry - (Date.now() + 30 * DAY)) < 60 * 1000);
});

test('sliding renewal: active session renews to 30 days, fresh one untouched, www redirects', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-session-'));
  const appPort = 29000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(appPort),
      DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const signup = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'slide@example.com', password: 'password123', name: 'Slide', company: 'Co' }),
  });
  assert.strictEqual(signup.status, 201);
  const setCookie = signup.headers.get('set-cookie');
  assert.match(setCookie, /Max-Age=2592000/);
  const cookie = setCookie.split(';')[0];

  // Fresh session (30 days left): no renewal cookie churn.
  const me1 = await fetch(base + '/api/auth/me', { headers: { Cookie: cookie } });
  assert.strictEqual(me1.status, 200);
  assert.strictEqual(me1.headers.get('set-cookie'), null);

  // Age the stored session to 10 days left, as if signed in 20 days ago.
  // The file store reloads per process, so restart is not needed: the
  // running server owns the data. Instead verify via a second signup
  // path is not possible, so edit then bounce the server.
  app.kill();
  await new Promise((r) => setTimeout(r, 300));
  const storeFile = path.join(dataDir, 'store.json');
  const data = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  assert.strictEqual(data.sessions.length, 1);
  data.sessions[0].expires_at = new Date(Date.now() + 10 * DAY).toISOString();
  fs.writeFileSync(storeFile, JSON.stringify(data));

  const app2 = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(appPort),
      DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app2.kill(); });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  // Activity with 10 days left renews cookie and stored expiry to 30.
  const me2 = await fetch(base + '/api/auth/me', { headers: { Cookie: cookie } });
  assert.strictEqual(me2.status, 200);
  assert.match(me2.headers.get('set-cookie') || '', /nautilus_session=/);
  assert.match(me2.headers.get('set-cookie') || '', /Max-Age=2592000/);
  const after = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const left = new Date(after.sessions[0].expires_at).getTime() - Date.now();
  assert.ok(left > 29 * DAY && left <= 30 * DAY, 'stored expiry renewed: ' + left / DAY);

  // www canonicalizes to the apex so cookies cannot split across hosts.
  const www = await new Promise((resolve, reject) => {
    require('http').get({
      host: '127.0.0.1', port: appPort, path: '/dashboard?x=1',
      headers: { Host: 'www.nautiluscx.com' },
    }, (res) => { res.resume(); resolve(res); }).on('error', reject);
  });
  assert.strictEqual(www.statusCode, 301);
  assert.strictEqual(www.headers.location, 'https://nautiluscx.com/dashboard?x=1');
});
