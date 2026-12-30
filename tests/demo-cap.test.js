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

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('demo capped at 2 per email+IP per day, global cap, logged-in unaffected', async (t) => {
  let chatCalls = 0;
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    chatCalls += 1;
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

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-demo-cap-'));
  const appPort = 21000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      DEMO_GLOBAL_DAILY_LIMIT: '3',
      // DEMO_DAILY_LIMIT deliberately unset: production default 2.
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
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

  for (const email of ['a@example.com', 'b@example.com']) {
    assert.strictEqual((await post('/api/unlock', { email })).status, 200);
  }

  // Personal cap: 2 pass, 3rd blocked with a plain message.
  assert.strictEqual((await demoCheck('a@example.com')).status, 200);
  assert.strictEqual((await demoCheck('a@example.com')).status, 200);
  const third = await demoCheck('a@example.com');
  assert.strictEqual(third.status, 429);
  const thirdBody = await third.json();
  assert.strictEqual(thirdBody.code, 'demo_limit_reached');
  assert.match(thirdBody.error, /2 free demo checks for today/);

  // Global cap: b's first check is the 3rd demo check overall and
  // passes; b's second hits the global cap, not the personal one.
  assert.strictEqual((await demoCheck('b@example.com')).status, 200);
  const globalBlocked = await demoCheck('b@example.com');
  assert.strictEqual(globalBlocked.status, 429);
  const globalBody = await globalBlocked.json();
  assert.strictEqual(globalBody.code, 'demo_global_limit_reached');
  assert.match(globalBody.error, /demo has hit its limit for today/);

  // Blocked checks never reached the checker: 3 demo checks ran,
  // each is 2 chat passes (full image + text audit).
  assert.strictEqual(chatCalls, 6);

  // Logged-in dashboard checks are not demo-capped.
  const signup = await post('/api/auth/signup', {
    email: 'owner@example.com', password: 'password123',
    name: 'Owner', company: 'Store',
  });
  assert.strictEqual(signup.status, 201);
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  const dash = await post('/api/analyze',
    { imageBase64, mimeType: 'image/jpeg' }, { Cookie: cookie });
  assert.strictEqual(dash.status, 200);
});
