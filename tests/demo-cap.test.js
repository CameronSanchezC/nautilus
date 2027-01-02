// Demo cap tests. Run: node --test tests/demo-cap.test.js
// Mock OpenAI only. No live calls, no credit spent.
// Global cap is set to 3 here so the test stays small; production
// default is 50. Personal cap stays at the production default of 2.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator, fetchCall } = require('./helpers/two-factor');

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

async function startMockOpenAi(t) {
  const state = { chatCalls: 0 };
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    state.chatCalls += 1;
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    const verdict = {
      verdict: 'likely_real', riskScore: 10, summary: 'Looks real.',
      textFindings: [], claimRegion: '', evidenceSignals: ['Clean photo.'],
      areasToZoom: [], recommendedNextStep: 'Proceed.',
      customerReply: 'Thanks for the photo.',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);
  t.after(() => mockOpenAi.close());
  return { state, openAiPort };
}

async function startApp(t, { dataDir, openAiPort, env = {} }) {
  const appPort = 21000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      DEMO_GLOBAL_DAILY_LIMIT: '3',
      // DEMO_DAILY_LIMIT deliberately unset: production default 2.
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (app.exitCode === null) app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const jpeg = fs.readFileSync(
    path.join(__dirname, '..', 'hero-options', 'A-dark-courier.jpg'));
  const imageBase64 = jpeg.toString('base64');
  const post = (apiPath, body, headers) => fetch(base + apiPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body),
  });
  const demoCheck = (email) =>
    post('/api/analyze', { email, imageBase64, mimeType: 'image/jpeg' });
  const stop = async () => {
    if (app.exitCode !== null) return;
    const exited = new Promise((resolve) => app.once('exit', resolve));
    app.kill();
    await exited;
  };
  return { app, base, post, demoCheck, imageBase64, stop };
}

test('demo capped at 2 per email+IP per day, global cap, logged-in unaffected', async (t) => {
  const { state, openAiPort } = await startMockOpenAi(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-demo-cap-'));
  const { base, post, demoCheck, imageBase64 } =
    await startApp(t, { dataDir, openAiPort });

  for (const email of ['a@example.com', 'b@example.com']) {
    assert.strictEqual((await post('/api/unlock', { email })).status, 200);
  }

  // Personal cap: 2 pass, 3rd blocked with a plain message. Each
  // success reports remaining checks so the page can swap Check for
  // Start free the moment the 2nd check finishes.
  const first = await demoCheck('a@example.com');
  assert.strictEqual(first.status, 200);
  assert.strictEqual((await first.json()).demo.remaining, 1);
  const second = await demoCheck('a@example.com');
  assert.strictEqual(second.status, 200);
  const secondBody = await second.json();
  assert.strictEqual(secondBody.demo.remaining, 0);
  assert.strictEqual(secondBody.demo.personalRemaining, 0);
  const third = await demoCheck('a@example.com');
  assert.strictEqual(third.status, 429);
  const thirdBody = await third.json();
  assert.strictEqual(thirdBody.code, 'demo_limit_reached');
  assert.strictEqual(thirdBody.demo.remaining, 0);
  assert.match(thirdBody.error, /2 free scans for today/);

  // Global cap: b's first scan is the 3rd demo scan overall and
  // passes with zero remaining (global cap reached), even though b
  // personally has one left; b's second hits the global cap.
  const bFirst = await demoCheck('b@example.com');
  assert.strictEqual(bFirst.status, 200);
  const bFirstBody = await bFirst.json();
  assert.strictEqual(bFirstBody.demo.personalRemaining, 1);
  assert.strictEqual(bFirstBody.demo.globalRemaining, 0);
  assert.strictEqual(bFirstBody.demo.remaining, 0);
  const globalBlocked = await demoCheck('b@example.com');
  assert.strictEqual(globalBlocked.status, 429);
  const globalBody = await globalBlocked.json();
  assert.strictEqual(globalBody.code, 'demo_global_limit_reached');
  assert.match(globalBody.error, /demo has hit its limit for today/);

  // Blocked checks never reached the checker: 3 demo checks ran,
  // each is 3 chat passes (full image + text audit + damage zoom).
  assert.strictEqual(state.chatCalls, 9);

  // Logged-in dashboard checks are not demo-capped.
  const signup = await post('/api/auth/signup', {
    email: 'owner@example.com', password: 'password123',
    name: 'Owner', company: 'Store',
  });
  assert.strictEqual(signup.status, 201);
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  await enableAuthenticator(fetchCall(base), cookie,
    'owner@example.com');
  const dash = await post('/api/analyze',
    { imageBase64, mimeType: 'image/jpeg' }, { Cookie: cookie });
  assert.strictEqual(dash.status, 200);
});

test('demo caps survive a restart (deploy does not reset them)', async (t) => {
  const { state, openAiPort } = await startMockOpenAi(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-demo-cap-'));

  // First boot: a uses both personal checks (global count now 2 of 3).
  const first = await startApp(t, { dataDir, openAiPort });
  for (const email of ['a@example.com', 'b@example.com']) {
    assert.strictEqual((await first.post('/api/unlock', { email })).status, 200);
  }
  assert.strictEqual((await first.demoCheck('a@example.com')).status, 200);
  assert.strictEqual((await first.demoCheck('a@example.com')).status, 200);
  await first.stop();

  // Cap hits are persisted as hashed buckets: no raw email or IP.
  const stored = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
  assert.ok(Array.isArray(stored.demoCapHits));
  assert.strictEqual(
    stored.demoCapHits.filter((h) => h.bucket.startsWith('demo:')).length, 4);
  const buckets = stored.demoCapHits.map((h) => h.bucket).join(' ');
  assert.ok(!buckets.includes('a@example.com'), 'bucket holds no raw email');
  assert.ok(!buckets.includes('127.0.0.1'), 'bucket holds no raw IP');

  // Second boot on the same store, like a deploy: a is still at the
  // personal cap, and the global count carried over too.
  const second = await startApp(t, { dataDir, openAiPort });
  const third = await second.demoCheck('a@example.com');
  assert.strictEqual(third.status, 429);
  assert.strictEqual((await third.json()).code, 'demo_limit_reached');

  // b's first scan is the 3rd overall and passes; the next hits the
  // persisted global cap even though this process only saw one scan.
  assert.strictEqual((await second.demoCheck('b@example.com')).status, 200);
  const globalBlocked = await second.demoCheck('b@example.com');
  assert.strictEqual(globalBlocked.status, 429);
  assert.strictEqual(
    (await globalBlocked.json()).code, 'demo_global_limit_reached');

  // Only the 3 allowed scans reached the scanner across both boots.
  assert.strictEqual(state.chatCalls, 9);
});

test('demo limit swaps Check button for Start free signup link', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  // Signup link sits in the Scan button's spot, hidden until needed.
  assert.match(html, /id="analyze-signup" href="\/signup" hidden>Start free/);
  assert.ok(html.includes('#analyze-btn[hidden],#analyze-signup[hidden]{display:none}'));
  // Both cap codes trigger the swap; switching email restores Check.
  assert.ok(html.includes('res.d.code === "demo_limit_reached"'));
  assert.ok(html.includes('res.d.code === "demo_global_limit_reached"'));
  assert.ok(html.includes('showDemoLimitSignup();'));
  assert.ok(html.includes('resetDemoLimitSignup();'));
  // No extra click: a finished check reporting zero remaining swaps
  // to Start free immediately (without stealing focus from verdict).
  assert.ok(html.includes('res.d.demo.remaining === 0'));
  assert.ok(html.includes('showDemoLimitSignup(false);'));
});

test('persisted cap store: expiry prunes, namespaces independent', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-demo-cap-'));
  process.env.DATA_DIR = dataDir;
  delete process.env.DATABASE_URL;
  delete require.cache[require.resolve('../lib/store')];
  const { createStore } = require('../lib/store');
  const store = createStore();
  await store.init();
  const day = 24 * 60 * 60 * 1000;
  const demo = (personalKey) => store.consumeDemoCap({
    namespace: 'demo', personalKey,
    personalLimit: 2, globalLimit: 3, windowMs: day,
  });

  assert.strictEqual((await demo('a@example.com|127.0.0.1')).remaining, 1);
  const lastA = await demo('a@example.com|127.0.0.1');
  assert.strictEqual(lastA.block, null);
  assert.strictEqual(lastA.remaining, 0);
  assert.strictEqual((await demo('a@example.com|127.0.0.1')).block, 'personal');
  // The personal block consumed no global hit: b is the 3rd overall,
  // which reaches the global cap, so remaining is 0 for b too.
  const bHit = await demo('b@example.com|127.0.0.1');
  assert.strictEqual(bHit.block, null);
  assert.strictEqual(bHit.personalRemaining, 1);
  assert.strictEqual(bHit.remaining, 0);
  assert.strictEqual((await demo('c@example.com|127.0.0.1')).block, 'global');

  // Demo verdict emails have their own namespace and counters.
  assert.strictEqual((await store.consumeDemoCap({
    namespace: 'demo-email', personalKey: 'a@example.com',
    personalLimit: 2, globalLimit: 50, windowMs: day,
  })).block, null);

  // Hits older than the window stop counting and are pruned for the
  // namespace being consumed; the other namespace is left alone.
  const old = new Date(Date.now() - day - 60 * 1000).toISOString();
  for (const hit of store.data.demoCapHits) hit.created_at = old;
  store.save();
  assert.strictEqual((await demo('a@example.com|127.0.0.1')).block, null);
  assert.strictEqual(store.data.demoCapHits.filter(
    (h) => h.bucket.startsWith('demo:')).length, 2);
  assert.strictEqual(store.data.demoCapHits.filter(
    (h) => h.bucket.startsWith('demo-email:')).length, 2);
});
