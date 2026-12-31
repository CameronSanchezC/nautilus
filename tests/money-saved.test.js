// Money saved estimate: hidden until the customer sets their own
// average refund/replacement cost in Profile. No default.
// Run: node --test tests/money-saved.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('dashboard, server, and store carry the savings wiring', () => {
  const dash = read('public/dashboard.html');
  for (const line of [
    'id="hero-savings"', 'Estimated saved this month',
    'id="acc-savings-input"', 'Average refund/replacement cost',
    'Leave blank to hide savings', 'renderSavings(d.savings || null)',
    '"/api/account/savings"', 'Estimated saved',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  const server = read('server.js');
  for (const line of [
    'handleUpdateSavings', "'/api/account/savings'", 'savingsFor',
    'estimatedSavedFor', 'Estimated saved if this claim is stopped',
  ]) assert.ok(server.includes(line), 'server: ' + line);
  const store = read('lib/store.js');
  assert.ok(store.includes(
    'ADD COLUMN IF NOT EXISTS avg_replacement_cost_cents BIGINT'));
  assert.strictEqual(
    store.split('async updateAvgReplacementCost(userId').length - 1, 2,
    'both store twins update the cost');
  assert.strictEqual(
    store.split('async flaggedCheckCounts(userId)').length - 1, 2,
    'both store twins count flagged checks');
  for (const file of ['public/dashboard.html', 'server.js', 'lib/store.js']) {
    assert.ok(!read(file).includes('—'), file + ': no em dash');
  }
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1',
    () => resolve(server.address().port)));
}
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('hidden until set, then totals, detail, CSV, API note', async (t) => {
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(isAudit
        ? { findings: [] }
        : {
          verdict: 'likely_ai_edited', riskScore: 88,
          summary: 'Damage looks painted in.', textFindings: [],
          claimRegion: '', evidenceSignals: ['Garbled label text.'],
          areasToZoom: [], recommendedNextStep: 'Ask for another photo.',
          customerReply: 'Thanks, could you send one more photo?',
        }) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-savings-'));
  const passwordHash = await auth.hashPassword('password123');
  const now = new Date();
  const thisMonth = now.toISOString();
  const lastMonth = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();
  const mkUser = (id, email, extra = {}) => ({
    id, email, password_hash: passwordHash, name: 'Test', company: 'Acme',
    plan: 'starter', checks_limit: 1000, is_suspended: false,
    email_verified_at: thisMonth, created_at: thisMonth, ...extra,
  });
  const mkCheck = (id, userId, verdict, createdAt, source = 'dashboard') => ({
    id, user_id: userId, email: '', verdict, risk: 88,
    claim_context: 'Torn hoodie', result_json: { summary: 'Edited.' },
    source, ticket_id: '', created_at: createdAt,
  });
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    unlocks: [], waitlist: [], sessions: [],
    checks: [
      mkCheck('c1', 'owner-1', 'likely_ai_edited', thisMonth),
      mkCheck('c2', 'admin-1', 'likely_ai_generated', thisMonth, 'gorgias'),
      mkCheck('c3', 'owner-1', 'likely_real', thisMonth),
      mkCheck('c4', 'owner-1', 'likely_ai_edited', thisMonth, 'training'),
      mkCheck('c5', 'member-1', 'likely_ai_edited', lastMonth),
    ],
    checkFeedback: [], userCheckFeedback: [], apiKeys: [],
    gorgiasConnections: [], emailLogs: [], totpChallenges: [],
    demoCapHits: [], settings: {},
    users: [
      mkUser('owner-1', 'owner@acme.com'),
      mkUser('admin-1', 'admin@acme.com',
        { team_owner_id: 'owner-1', team_role: 'admin' }),
      mkUser('member-1', 'member@acme.com',
        { team_owner_id: 'owner-1', team_role: 'member' }),
    ],
  }));

  const appPort = 25000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(appPort),
      DATA_DIR: dataDir, DATABASE_URL: '', ALLOW_EPHEMERAL_STORE: '1',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body, headers } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: { 'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}), ...(headers || {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* csv */ }
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, data, text,
      cookie: setCookie ? setCookie.split(';')[0] : cookie };
  };
  const login = async (email) => {
    const res = await call('POST', '/api/auth/login',
      { body: { email, password: 'password123' } });
    assert.strictEqual(res.status, 200, email + ' login');
    if (res.data.twoFactorRequired) {
      return (await completeLogin(call, res, email)).cookie;
    }
    if (res.data.twoFactorSetupRequired) {
      await enableAuthenticator(call, res.cookie, email);
    }
    return res.cookie;
  };
  const ownerCookie = await login('owner@acme.com');
  const adminCookie = await login('admin@acme.com');
  const memberCookie = await login('member@acme.com');

  // Unset: no savings anywhere.
  let res = await call('GET', '/api/dashboard', { cookie: ownerCookie });
  assert.strictEqual(res.data.user.avgReplacementCost, null);
  assert.strictEqual(res.data.user.canEditSavings, true);
  assert.strictEqual(res.data.savings, null);
  assert.ok(res.data.checks.every((c) => !('estimatedSaved' in c)));
  res = await call('GET', '/api/checks/c1', { cookie: ownerCookie });
  assert.ok(!('estimatedSaved' in res.data.check));
  res = await call('GET', '/api/checks/export.csv', { cookie: ownerCookie });
  assert.ok(!res.text.includes('estimated_saved'), 'no CSV column unset');

  // Member views but cannot edit; bounds enforced.
  res = await call('GET', '/api/auth/me', { cookie: memberCookie });
  assert.strictEqual(res.data.user.canEditSavings, false);
  res = await call('POST', '/api/account/savings',
    { cookie: memberCookie, body: { avgReplacementCost: 60 } });
  assert.strictEqual(res.status, 403);
  for (const bad of [0, -5, 100001, 'abc', true]) {
    res = await call('POST', '/api/account/savings',
      { cookie: ownerCookie, body: { avgReplacementCost: bad } });
    assert.strictEqual(res.status, 400, 'reject ' + bad);
  }

  // Admin sets it on the owner row; whole team sees the totals.
  // This month: 2 flagged (training excluded). All time: 3.
  res = await call('POST', '/api/account/savings',
    { cookie: adminCookie, body: { avgReplacementCost: '$75.50' } });
  assert.strictEqual(res.status, 200, JSON.stringify(res.data));
  assert.strictEqual(res.data.user.avgReplacementCost, 75.5);
  assert.deepStrictEqual(res.data.savings, {
    avgReplacementCost: 75.5,
    flaggedThisMonth: 2,
    estimatedSavedThisMonth: 151,
    flaggedAllTime: 3,
    estimatedSavedAllTime: 226.5,
  });
  res = await call('GET', '/api/dashboard', { cookie: memberCookie });
  assert.strictEqual(res.data.savings.estimatedSavedThisMonth, 151);
  const flagged = res.data.checks.find((c) => c.id === 'c1');
  assert.strictEqual(flagged.estimatedSaved, 75.5);
  const real = res.data.checks.find((c) => c.id === 'c3');
  assert.ok(!('estimatedSaved' in real));
  res = await call('GET', '/api/checks/c1', { cookie: ownerCookie });
  assert.strictEqual(res.data.check.estimatedSaved, 75.5);
  res = await call('GET', '/api/checks/export.csv', { cookie: ownerCookie });
  assert.ok(res.text.split('\r\n')[0].endsWith(',estimated_saved'));
  assert.ok(res.text.includes('"75.50"'), 'flagged row carries the amount');

  // API check: estimatedSaved field plus the note line.
  res = await call('POST', '/api/keys',
    { cookie: ownerCookie, body: { name: 'Savings test' } });
  assert.strictEqual(res.status, 201, JSON.stringify(res.data));
  const imageBase64 = fs.readFileSync(
    path.join(root, 'hero-options', 'A-dark-courier.jpg')).toString('base64');
  res = await call('POST', '/api/v1/check', {
    headers: { Authorization: 'Bearer ' + res.data.key },
    body: { imageBase64, mimeType: 'image/jpeg', claim: 'Torn hoodie' },
  });
  assert.strictEqual(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  assert.strictEqual(res.data.estimatedSaved, 75.5);
  assert.ok(res.data.noteText.includes(
    'Estimated saved if this claim is stopped: $75.50'));

  // Clear hides it all again.
  res = await call('POST', '/api/account/savings',
    { cookie: ownerCookie, body: { avgReplacementCost: null } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.data.savings, null);
  res = await call('GET', '/api/dashboard', { cookie: ownerCookie });
  assert.strictEqual(res.data.savings, null);
  assert.strictEqual(res.data.user.avgReplacementCost, null);
});
