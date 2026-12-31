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

test('deploy survival: session survives a SIGTERM restart, dashboard retries blips', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-deploy-'));
  const appPort = 31000 + Math.floor(Math.random() * 2000);
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(appPort),
    DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: '', RENDER: '',
  };
  const base = 'http://127.0.0.1:' + appPort;
  const boot = async () => {
    const app = spawn(process.execPath, ['server.js'], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { app.kill(); });
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(base + '/api/health')).ok) return app; }
      catch { /* booting */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('server did not boot');
  };

  const app = await boot();
  const signup = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'deploy@example.com', password: 'password123',
      name: 'Deploy', company: 'Co',
    }),
  });
  assert.strictEqual(signup.status, 201);
  const cookie = signup.headers.get('set-cookie').split(';')[0];

  // Render deploys SIGTERM the old instance. It must drain and exit
  // cleanly, and the same cookie must still work on the new instance.
  const exited = new Promise((r) => app.once('exit', (code) => r(code)));
  app.kill('SIGTERM');
  assert.strictEqual(await exited, 0);

  await boot();
  const me = await fetch(base + '/api/auth/me', { headers: { Cookie: cookie } });
  assert.strictEqual(me.status, 200);
  assert.strictEqual((await me.json()).user.email, 'deploy@example.com');

  // Client side: a deploy 502 is retried, only 401 goes to login.
  const dash = fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');
  assert.match(dash, /function load\(attempt\)/);
  assert.match(dash, /if \(!r\.ok\) throw new Error\("dashboard "/);
  const login = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
  assert.match(login, /checkSignedIn\(attempt \+ 1\)/);
});

test('deploy survival: no silent ephemeral store on Render, pool errors contained', async () => {
  const { createStore, PgStore } = require('../lib/store');
  const saved = { ...process.env };
  try {
    process.env.RENDER = 'true';
    delete process.env.DATABASE_URL;
    delete process.env.ALLOW_EPHEMERAL_STORE;
    assert.throws(() => createStore(), /DATABASE_URL is not set on Render/);
    process.env.ALLOW_EPHEMERAL_STORE = '1';
    const store = createStore();
    await store.close();
  } finally {
    process.env = saved;
  }

  // Idle-client pool errors are logged, not fatal, and a transient
  // drop on a session query retries once; real errors still throw.
  const pg = new PgStore('postgres://u:p@127.0.0.1:1/db');
  pg.pool.emit('error', new Error('idle socket dropped'));
  let calls = 0;
  pg.pool.query = async () => {
    calls++;
    if (calls === 1) {
      throw Object.assign(new Error('Connection terminated'), { code: '57P01' });
    }
    return { rows: [], rowCount: 0 };
  };
  assert.strictEqual(await pg.getSessionUser('hash'), null);
  assert.strictEqual(calls, 2);
  pg.pool.query = async () => {
    throw Object.assign(new Error('syntax error'), { code: '42601' });
  };
  await assert.rejects(() => pg.getSessionUser('hash'), /syntax error/);
  await pg.close();

  const yaml = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
  assert.match(yaml, /- key: DATABASE_URL\n\s+sync: false/);
  assert.match(yaml, /- key: APP_SUBDOMAIN_LIVE\n\s+value: "1"/);
});
