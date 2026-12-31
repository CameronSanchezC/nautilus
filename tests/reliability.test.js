// Reliability: frontend retries with Reconnecting banner, writes
// never auto-retried, readiness health gating deploys, compact
// Admin email config status.
// Run: node --test tests/reliability.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const reliability = require('../public/assets/reliability.js');

function fakeBanner() {
  return {
    shown: 0, hidden: 0,
    show() { this.shown += 1; },
    hide() { this.hidden += 1; },
  };
}
const noSleep = async () => {};
const jsonResponse = (status, body = {}) => new Response(
  JSON.stringify(body),
  { status, headers: { 'Content-Type': 'application/json' } });

test('GET retries transient 503s with banner, then recovers', async () => {
  let calls = 0;
  const banner = fakeBanner();
  const fetchFn = reliability.createReliableFetch({
    banner, sleep: noSleep, delays: [1, 1, 1],
    fetch: async () => {
      calls += 1;
      return calls < 3 ? jsonResponse(503) : jsonResponse(200, { ok: true });
    },
  });
  const res = await fetchFn('/api/dashboard');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(calls, 3);
  assert.strictEqual(banner.shown, 1);
  assert.strictEqual(banner.hidden, 1);
});

test('GET retries network drops, capped, then surfaces the failure', async () => {
  let calls = 0;
  const banner = fakeBanner();
  const fetchFn = reliability.createReliableFetch({
    banner, sleep: noSleep, delays: [1, 1],
    fetch: async () => { calls += 1; throw new TypeError('Load failed'); },
  });
  await assert.rejects(fetchFn('/api/auth/me'), /Load failed/);
  assert.strictEqual(calls, 3, 'initial try plus capped retries');
  assert.strictEqual(banner.shown, 1);
  assert.strictEqual(banner.hidden, 1);
});

test('401 and 403 (auth and two-factor gating) return immediately', async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const banner = fakeBanner();
    const fetchFn = reliability.createReliableFetch({
      banner, sleep: noSleep, delays: [1, 1, 1],
      fetch: async () => { calls += 1; return jsonResponse(status); },
    });
    const res = await fetchFn('/api/dashboard');
    assert.strictEqual(res.status, status);
    assert.strictEqual(calls, 1);
    assert.strictEqual(banner.shown, 0);
  }
});

test('POST writes are never auto-retried and fail with plain copy', async () => {
  let calls = 0;
  const fetchFn = reliability.createReliableFetch({
    banner: fakeBanner(), sleep: noSleep, delays: [1, 1, 1],
    fetch: async () => { calls += 1; throw new TypeError('Load failed'); },
  });
  const res = await fetchFn('/api/analyze', { method: 'POST', body: '{}' });
  assert.strictEqual(calls, 1, 'check POST sent exactly once');
  assert.strictEqual(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /Connection lost/);
  assert.match(body.error, /nothing is sent twice/);

  // A 503 answer to a write is also converted, not retried.
  calls = 0;
  const fetch503 = reliability.createReliableFetch({
    banner: fakeBanner(), sleep: noSleep, delays: [1, 1, 1],
    fetch: async () => { calls += 1; return jsonResponse(503); },
  });
  const res2 = await fetch503('/api/auth/login', { method: 'POST' });
  assert.strictEqual(calls, 1);
  assert.match((await res2.json()).error, /Connection lost/);
});

test('explicitly idempotent calls may opt in to retry', async () => {
  let calls = 0;
  const fetchFn = reliability.createReliableFetch({
    banner: fakeBanner(), sleep: noSleep, delays: [1, 1],
    fetch: async (input, init) => {
      calls += 1;
      assert.ok(!init || !('nautilusRetry' in init),
        'opt-in flag stripped before sending');
      return calls < 2 ? jsonResponse(502) : jsonResponse(200);
    },
  });
  const res = await fetchFn('/api/account/notifications',
    { method: 'POST', nautilusRetry: true });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(calls, 2);
});

test('external and non-API requests pass through untouched', async () => {
  let calls = 0;
  const fetchFn = reliability.createReliableFetch({
    banner: fakeBanner(), sleep: noSleep, delays: [1, 1],
    origin: 'https://app.nautiluscx.com',
    fetch: async () => { calls += 1; return jsonResponse(503); },
  });
  assert.strictEqual((await fetchFn('https://example.com/api/x')).status, 503);
  assert.strictEqual((await fetchFn('/plans')).status, 503);
  assert.strictEqual(calls, 2, 'no retries outside own API');
});

test('pages load the reliability layer and banner copy is calm', () => {
  for (const page of ['dashboard', 'admin', 'login', 'two-factor-setup',
    'signup', 'magic-login', 'accept-invite']) {
    const html = fs.readFileSync(
      path.join(root, 'public', page + '.html'), 'utf8');
    assert.ok(html.includes('<script src="/assets/reliability.js"></script>'),
      page + ' loads reliability.js');
  }
  const js = fs.readFileSync(
    path.join(root, 'public/assets/reliability.js'), 'utf8');
  assert.ok(js.includes('Reconnecting...'));
  assert.ok(!js.includes('—'), 'no em dashes');
});

test('admin email config card is compact and collapsible', () => {
  const admin = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
  // Small one-line title, status pill, small provider, small Refresh.
  assert.ok(admin.includes('<h2>Email config</h2>'));
  assert.ok(!admin.includes('<h2>Config status</h2>'),
    'no giant wrapping heading');
  assert.ok(admin.includes(
    '.email-config-title h2{margin:0;font-family:var(--sans);font-size:16px'));
  assert.ok(admin.includes('white-space:nowrap}'),
    'title stays on one line');
  assert.ok(admin.includes(
    'class="pill pill-plan" id="email-config-summary">Loading</span>'),
    'status pill');
  assert.ok(admin.includes('id="email-config-provider"'),
    'provider shown small beside the pill');
  assert.ok(admin.includes(
    'class="btn btn-ghost btn-xs" type="button" id="email-refresh"'),
    'small Refresh button right');
  assert.ok(admin.includes('.email-config-panel{padding:16px 18px'),
    'no wasted height');
  assert.ok(admin.includes(
    '<details class="email-config-details" id="email-config-details">'),
    'details collapsed by default (no open attribute)');
  assert.ok(admin.includes('content:"Show details"'));
  assert.ok(admin.includes('content:"Hide details"'));
  assert.ok(admin.includes('id="email-config"'), 'full rows still present');
  assert.ok(admin.includes('? "Configured" : "Not configured"'));
  assert.ok(admin.includes('config.configured ? "pill-on" : "pill-off"'));
  assert.ok(admin.includes(
    '$("email-config-provider").textContent = config.provider || "";'));
  // Mobile stacks clean with tighter padding and rows.
  assert.ok(admin.includes('@media(max-width:520px){.email-config-panel{padding:14px}'));
});

test('render.yaml gates deploys on readiness health, paid plan', () => {
  const yaml = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
  assert.match(yaml, /healthCheckPath: \/api\/health/);
  assert.match(yaml, /plan: starter/);
  assert.ok(!/plan: free/.test(yaml),
    'free instances are replaced in place, no zero downtime');
  const smoke = fs.readFileSync(
    path.join(root, 'scripts/deploy-smoke.js'), 'utf8');
  assert.ok(smoke.includes('/api/health'));
  assert.ok(smoke.includes('/login'));
  assert.ok(smoke.includes('process.exit(1)'));
});

async function boot(t, env) {
  const port = 33000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port),
      OPENAI_API_KEY: '', RENDER: '', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  return { app, base: 'http://127.0.0.1:' + port };
}

test('health is ready only with migrations done and database answering', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-health-'));
  const { base } = await boot(t, { DATA_DIR: dataDir, DATABASE_URL: '' });
  let body = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      body = await res.json();
      if (res.status === 200) break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.ready, true);
  assert.strictEqual(body.migrations, 'complete');
  assert.strictEqual(body.database, 'ok');
  assert.strictEqual(body.storage, 'file');
  const asset = await fetch(base + '/assets/reliability.js');
  assert.strictEqual(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  assert.match(await asset.text(), /Reconnecting/);
});

test('both store backends expose ping via the real factory', async () => {
  // Regression: Render deployed new server.js before new
  // lib/store.js (per-folder upload commits) and health wedged
  // on "store.ping is not a function". Both backends must expose
  // ping, and databaseReady must tolerate a store without one.
  const { createStore, PgStore, FileStore } = require('../lib/store');
  assert.strictEqual(typeof PgStore.prototype.ping, 'function');
  assert.strictEqual(typeof FileStore.prototype.ping, 'function');
  const saved = process.env.DATABASE_URL;
  try {
    delete process.env.DATABASE_URL;
    const fileStore = createStore();
    assert.ok(fileStore instanceof FileStore);
    assert.strictEqual(await fileStore.ping(), true);
    process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/nope';
    const pgStore = createStore();
    assert.ok(pgStore instanceof PgStore);
    assert.strictEqual(typeof pgStore.ping, 'function');
    await pgStore.close();
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  }
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.ok(server.includes("typeof store.ping === 'function'"),
    'health tolerates a store without ping (partial deploy)');
});

test('health reports 503, no secrets, when the database is down', async (t) => {
  const { base } = await boot(t, {
    DATABASE_URL: 'postgres://nobody:secretpw@127.0.0.1:1/nope',
  });
  let status = 0;
  let body = null;
  for (let i = 0; i < 75; i++) {
    try {
      const res = await fetch(base + '/api/health');
      status = res.status;
      body = await res.json();
      if (status === 503 && body.migrations === 'failed') break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.strictEqual(status, 503);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.ready, false);
  assert.strictEqual(body.database, 'unavailable');
  assert.ok(!JSON.stringify(body).includes('secretpw'),
    'health never leaks credentials');
});
