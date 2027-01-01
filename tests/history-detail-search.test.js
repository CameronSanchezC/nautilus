// History detail drawer data + search/filter/pagination/export.
// Run: node --test tests/history-detail-search.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('dashboard exposes detail copy and history controls', () => {
  const dash = read('public/dashboard.html');
  for (const line of [
    'id="history-q"',
    'id="history-verdict"',
    'id="history-source"',
    'id="history-checked-by"',
    'id="history-from"',
    'id="history-to"',
    'id="history-export"',
    'id="history-more"',
    'Load more',
    'Export CSV',
    'Copy reply',
    'Copy evidence',
    'copyToClipboard',
    'navigator.clipboard.writeText',
    'document.execCommand("copy")',
    '"/api/checks/" + encodeURIComponent(c.id)',
    '"/api/checks?" + params.toString()',
    '"/api/checks/export.csv"',
    'No scans match those filters.',
    'historyTotal',
  ]) assert.ok(dash.includes(line), line);
  assert.ok(!dash.includes('—'), 'dashboard: no em dash');
  const server = read('server.js');
  for (const line of [
    'handleListChecks',
    'handleCheckDetail',
    'handleChecksExport',
    'csvCell',
    'historyTotal',
  ]) assert.ok(server.includes(line), line);
  const store = read('lib/store.js');
  for (const line of [
    'async searchChecks(userId, rawFilters = {})',
    'async getCheckDetail(userId, checkId)',
    'async countTeamChecks(userId)',
    'normalizeCheckDetail',
    'cleanCheckFilters',
    'checks_user_created_idx',
  ]) assert.ok(store.includes(line), line);
  // Both store twins implement the history methods.
  assert.strictEqual(
    store.split('async searchChecks(userId').length - 1, 2);
  assert.strictEqual(
    store.split('async getCheckDetail(userId').length - 1, 2);
});

// Regression (Dec 31, 2026): the check -> scan rename changed the
// history filter id arrays to "history-scanned-by" while the input
// kept id="history-checked-by". $(id).addEventListener on null threw
// during dashboard init, before load() and showSection(), so the
// sidebar rendered and main stayed blank. Every element id the
// dashboard/admin JS looks up must exist in the same page.
test('every JS element id reference exists in dashboard and admin', () => {
  for (const page of ['public/dashboard.html', 'public/admin.html']) {
    const html = read(page);
    const ids = new Set([...html.matchAll(/id="([^"]+)"/g)]
      .map((m) => m[1]));
    const refs = new Set();
    for (const re of [
      /\$\("([^"]+)"\)/g,
      /getElementById\("([^"]+)"\)/g,
      /querySelector(?:All)?\("#([A-Za-z0-9\-_]+)"\)/g,
    ]) for (const m of html.matchAll(re)) refs.add(m[1]);
    // Id arrays wired with $(id), e.g. ["history-q", ...].forEach.
    for (const m of html.matchAll(
      /\[((?:"[a-z0-9\-]+",?\s*)+)\]\s*(?:\n\s*)?\.forEach/g)) {
      if (!html.slice(m.index, m.index + 400).includes('$(id)')) continue;
      for (const r of m[1].matchAll(/"([a-z0-9\-]+)"/g)) refs.add(r[1]);
    }
    const missing = [...refs].filter((r) => !ids.has(r));
    assert.deepStrictEqual(missing, [],
      page + ' JS references missing element ids: ' + missing.join(', '));
  }
});

test('history toolbar is one compact row, headings not repeated', () => {
  const dash = read('public/dashboard.html');
  // One clean heading, toolbar directly in the card.
  assert.ok(dash.includes(
    '<div class="section-head"><h1>History</h1>'));
  assert.ok(!dash.includes('<h1>Scan history.</h1>'));
  assert.ok(!dash.includes('<h2>All scans</h2>'));
  assert.ok(dash.includes('<div class="panel history-panel">'));
  assert.ok(dash.includes('.history-panel{padding:20px}'));
  assert.ok(dash.includes('.history-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'));
  // Every control the same 40px height, selects styled with chevron.
  assert.ok(dash.includes(
    '.history-toolbar input,.history-toolbar select{height:40px;min-height:40px'));
  assert.ok(dash.includes('appearance:none'));
  assert.ok(dash.includes('.history-toolbar .history-search{flex:2 1 220px'));
  assert.ok(dash.includes('.history-toolbar select{flex:0 1 152px'));
  assert.ok(dash.includes('.history-toolbar .history-teammate{flex:1 1 168px'));
  assert.ok(dash.includes('.history-dates{display:flex;align-items:center;gap:6px'));
  assert.ok(dash.includes('.history-actions{display:flex;gap:8px;margin-left:auto'));
  assert.ok(dash.includes('.history-actions .btn{min-height:40px'));
  // No giant visible labels; aria labels carry the names.
  for (const line of [
    'aria-label="Search claim or ticket ID"',
    'aria-label="Verdict"',
    'aria-label="Source"',
    'aria-label="Teammate email"',
    '<label for="history-from">From ',
    '<label for="history-to">To ',
  ]) assert.ok(dash.includes(line), line);
  assert.ok(!dash.includes('class="history-controls"'));
  // Wraps clean: tablet search full width, mobile stacked.
  assert.ok(dash.includes('@media(max-width:900px){'));
  assert.ok(dash.includes('.history-toolbar .history-search{flex:1 1 100%}'));
  assert.ok(dash.includes('@media(max-width:560px){'));
  assert.ok(dash.includes(
    '.history-toolbar select,.history-toolbar .history-teammate{flex:1 1 100%}'));
  // Same trim across dashboard: no eyebrow pills, no repeated
  // card titles under a heading that already says it.
  assert.ok(!dash.includes('class="eyebrow2"'), 'no eyebrow pills');
  for (const gone of ['<h2>New scan</h2>', '<h2>Plan &amp; payment</h2>',
    '<h2>API keys &amp; Gorgias</h2>', '<h2>People</h2>',
    '<div class="kicker">Billing</div>',
    '<div class="kicker">Integrations</div>',
    '<div class="kicker">Team</div>']) {
    assert.ok(!dash.includes(gone), gone);
  }
  for (const head of ['Run a scan', 'Billing',
    'Integrations', 'History', 'Team']) {
    assert.ok(dash.includes(
      '<div class="section-head"><h1>' + head + '</h1>'), head);
  }
  // Settings is the left nav title; account heading follows the page.
  assert.ok(dash.includes('<div class="settings-nav-title">Settings</div>'));
  assert.ok(dash.includes('<h1 id="account-title">Profile</h1>'));
  assert.ok(dash.includes(
    '.section-head h1{font-size:26px;font-weight:650'));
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

test('detail, search, filters, pagination, export, isolation', async (t) => {
  const jpeg = fs.readFileSync(path.join(root, 'hero-options', 'A-dark-courier.jpg'));
  const imageBase64 = jpeg.toString('base64');
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    const text = JSON.stringify(body);
    if (text.includes('text-audit pass')) {
      return res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ findings: [] }) } }],
      }));
    }
    const edited = text.includes('edited-case');
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        verdict: edited ? 'likely_ai_edited' : 'likely_real',
        riskScore: edited ? 88 : 9,
        summary: edited ? 'Damage looks painted in.' : 'Looks like a real photo.',
        evidenceSignals: edited
          ? ['Tear cuts across the fabric pattern.', 'No loose threads.']
          : ['Stitching follows the seam.'],
        textFindings: [],
        claimRegion: '',
        recommendedNextStep: 'Ask for one more photo before deciding.',
        customerReply: 'Thanks for the photo. Could you send one more showing the full item?',
      }) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-history-'));
  const appPort = 27000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      OPENAI_API_KEY: 'test-openai-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* CSV */ }
    return {
      status: res.status,
      data,
      text,
      headers: res.headers,
      cookie: (res.headers.get('set-cookie') || '').split(';')[0] || cookie,
    };
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Test', company: 'Store' },
    });
    assert.strictEqual(r.status, 201, email);
    await enableAuthenticator(call, r.cookie, email);
    return r.cookie;
  };
  const check = async (cookie, claimContext) => {
    const r = await call('POST', '/api/analyze', {
      cookie,
      body: { imageBase64, mimeType: 'image/jpeg', claimContext },
    });
    assert.strictEqual(r.status, 200, claimContext + ' ' + r.text);
    return r.data.check;
  };

  const a = await signup('owner@store.example.com');
  const b = await signup('other@store.example.com');
  const edited = await check(a, 'edited-case torn hoodie');
  await check(a, 'real-case shampoo leak');
  await check(a, '=2+5, "quoted" claim');
  const bCheck = await check(b, 'edited-case other team hoodie');

  // Detail: full stored evidence/reply, owner only.
  const detail = await call('GET', '/api/checks/' + edited.id, { cookie: a });
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(detail.data.check.summary, 'Damage looks painted in.');
  assert.deepStrictEqual(detail.data.check.evidence, [
    'Tear cuts across the fabric pattern.', 'No loose threads.']);
  assert.match(detail.data.check.recommendedNextStep, /one more photo/);
  assert.match(detail.data.check.customerReply, /Thanks for the photo/);
  assert.ok(!JSON.stringify(detail.data).includes('gorgiasAttachmentKey'));
  assert.strictEqual(
    (await call('GET', '/api/checks/' + edited.id, { cookie: b })).status,
    404, 'another team cannot read detail');
  assert.strictEqual(
    (await call('GET', '/api/checks/' + edited.id)).status, 401);
  assert.strictEqual(
    (await call('GET', '/api/checks/nope', { cookie: a })).status, 404);

  // Dashboard badge total is the real total, not the page size.
  const dash = await call('GET', '/api/dashboard', { cookie: a });
  assert.strictEqual(dash.data.historyTotal, 3);

  // Search + filters.
  const all = await call('GET', '/api/checks', { cookie: a });
  assert.strictEqual(all.data.total, 3);
  assert.strictEqual(all.data.checks.length, 3);
  assert.ok(!all.text.includes(bCheck.id), 'team isolation in list');
  const q = await call('GET', '/api/checks?q=hoodie', { cookie: a });
  assert.strictEqual(q.data.total, 1);
  assert.strictEqual(q.data.checks[0].id, edited.id);
  const verdict = await call(
    'GET', '/api/checks?verdict=likely_ai_edited', { cookie: a });
  assert.strictEqual(verdict.data.total, 1);
  const source = await call('GET', '/api/checks?source=gorgias', { cookie: a });
  assert.strictEqual(source.data.total, 0);
  const byMe = await call(
    'GET', '/api/checks?checkedBy=owner@store.example.com', { cookie: a });
  assert.strictEqual(byMe.data.total, 3);
  const byOther = await call(
    'GET', '/api/checks?checkedBy=other@store.example.com', { cookie: a });
  assert.strictEqual(byOther.data.total, 0);
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  const future = await call(
    'GET', '/api/checks?from=' + encodeURIComponent(tomorrow), { cookie: a });
  assert.strictEqual(future.data.total, 0);
  const past = await call(
    'GET', '/api/checks?to=' + encodeURIComponent(tomorrow), { cookie: a });
  assert.strictEqual(past.data.total, 3);
  // Wildcards in search are literal, not pattern matching.
  const wild = await call('GET', '/api/checks?q=%25', { cookie: a });
  assert.strictEqual(wild.data.total, 0);

  // Pagination: pages do not overlap and cover the total.
  const page1 = await call('GET', '/api/checks?limit=2&offset=0', { cookie: a });
  const page2 = await call('GET', '/api/checks?limit=2&offset=2', { cookie: a });
  assert.strictEqual(page1.data.checks.length, 2);
  assert.strictEqual(page2.data.checks.length, 1);
  assert.strictEqual(page1.data.total, 3);
  const ids = [...page1.data.checks, ...page2.data.checks].map((c) => c.id);
  assert.strictEqual(new Set(ids).size, 3);

  // CSV export of the filtered view, formula injection neutralized.
  const csv = await call('GET', '/api/checks/export.csv', { cookie: a });
  assert.strictEqual(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.strictEqual(csv.headers.get('x-nautilus-export-total'), '3');
  assert.ok(csv.text.startsWith(
    'date,verdict,risk_score,claim,source,ticket_id,checked_by'));
  assert.ok(csv.text.includes('likely_ai_edited'));
  assert.ok(csv.text.includes('owner@store.example.com'));
  assert.ok(csv.text.includes('"\'=2+5, ""quoted"" claim"'),
    'formula claim is quoted and prefixed: ' + csv.text);
  assert.ok(!csv.text.includes('other@store.example.com'));
  const csvFiltered = await call(
    'GET', '/api/checks/export.csv?verdict=likely_ai_edited', { cookie: a });
  assert.strictEqual(
    csvFiltered.headers.get('x-nautilus-export-total'), '1');
  assert.ok(!csvFiltered.text.includes('shampoo'));
  assert.strictEqual(
    (await call('GET', '/api/checks/export.csv')).status, 401);
});
