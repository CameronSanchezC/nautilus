// Admin Training section tests. Run: node --test tests/training.test.js
// Labels, stats, filters, and JSON/CSV export. Everything is mocked
// locally: no live OpenAI calls and no photos are stored or exported.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('admin page has a Training section with review and export controls', () => {
  const html = read('public/admin.html');
  for (const line of [
    'data-nav="training"',
    'data-section="training"',
    'id="training-stats"',
    'id="training-filter"',
    'id="training-list"',
    '/api/admin/training/export?format=json',
    '/api/admin/training/export?format=csv',
    'data-training-label',
    'Photos are not stored',
    'False positives',
  ]) assert.ok(html.includes(line), line);
  assert.ok(!html.includes('\u2014'), 'no em dash');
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

test('training API is admin-only and labels drive stats and exports', async (t) => {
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
    let verdict = {
      verdict: 'uncertain', riskScore: 50, summary: 'Mixed evidence.',
      evidenceSignals: ['Lighting is hard to read.'],
    };
    if (text.includes('case-real-correct')) {
      verdict = {
        verdict: 'likely_real', riskScore: 5, summary: 'Looks real.',
        evidenceSignals: ['Printed text is clean.'],
      };
    } else if (text.includes('case-edited-wrong')) {
      verdict = {
        verdict: 'likely_ai_edited', riskScore: 90, summary: 'Damage looks added.',
        evidenceSignals: ['Garbled text on the seal.'],
      };
    } else if (text.includes('case-real-wrong')) {
      verdict = {
        verdict: 'likely_real', riskScore: 12, summary: 'Looks real.',
        evidenceSignals: ['No edit signs found.'],
      };
    }
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        ...verdict,
        textFindings: [],
        claimRegion: '',
        areasToZoom: [],
        recommendedNextStep: 'Ask for another photo.',
        customerReply: '',
      }) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-training-test-'));
  const appPort = 23000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      ADMIN_EMAILS: 'admin@example.com',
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
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Test', company: 'Store' },
    });
    assert.strictEqual(r.status, 201, email);
    return r;
  };

  // Unauthenticated and non-admin users cannot read, label, or export.
  assert.strictEqual((await call('GET', '/api/admin/training')).status, 401);
  assert.strictEqual((await call('GET', '/api/admin/training/export?format=json')).status, 401);
  const free = await signup('free@example.com');
  assert.strictEqual((await call('GET', '/api/admin/training',
    { cookie: free.cookie })).status, 403);
  assert.strictEqual((await call('POST', '/api/admin/training/123/feedback', {
    cookie: free.cookie, body: { label: 'correct' },
  })).status, 403);
  assert.strictEqual((await call('GET', '/api/admin/training/export?format=csv',
    { cookie: free.cookie })).status, 403);

  const admin = await signup('admin@example.com');
  const ac = admin.cookie;
  const cases = [
    'case-real-correct',
    'case-edited-wrong',
    'case-real-wrong',
    'case-uncertain-unsure',
  ];
  const checkIds = {};
  for (const claimContext of cases) {
    const checked = await call('POST', '/api/analyze', {
      cookie: ac,
      body: { imageBase64, mimeType: 'image/jpeg', claimContext },
    });
    assert.strictEqual(checked.status, 200, claimContext);
    checkIds[claimContext] = checked.data.check.id;
  }

  const initial = await call('GET', '/api/admin/training?filter=unlabeled',
    { cookie: ac });
  assert.strictEqual(initial.status, 200);
  assert.strictEqual(initial.data.checks.length, 4);
  assert.strictEqual(initial.data.stats.totalChecks, 4);
  assert.strictEqual(initial.data.stats.unlabeled, 4);
  assert.strictEqual(initial.data.stats.accuracy, null);
  const edited = initial.data.checks.find(
    (c) => c.claimContext === 'case-edited-wrong');
  assert.strictEqual(edited.verdict, 'likely_ai_edited');
  assert.strictEqual(edited.risk, 90);
  assert.strictEqual(edited.source, 'dashboard');
  assert.deepStrictEqual(edited.evidence, ['Garbled text on the seal.']);
  assert.strictEqual(edited.feedback, null);

  const label = async (claimContext, feedbackLabel, note) => {
    const r = await call(
      'POST',
      '/api/admin/training/' + encodeURIComponent(checkIds[claimContext]) + '/feedback',
      { cookie: ac, body: { label: feedbackLabel, note } });
    assert.strictEqual(r.status, 200, claimContext);
    assert.strictEqual(r.data.check.feedback.label, feedbackLabel);
    assert.strictEqual(r.data.check.feedback.note, note);
    assert.strictEqual(r.data.check.feedback.reviewedBy, 'admin@example.com');
    return r;
  };
  await label('case-real-correct', 'correct', 'Real damage photo.');
  await label('case-edited-wrong', 'wrong', '=SUM(A1:A2), "quoted" note');
  await label('case-real-wrong', 'wrong', 'Edited damage was missed.');
  const labeled = await label('case-uncertain-unsure', 'unsure', 'Need the original.');

  const stats = labeled.data.stats;
  assert.strictEqual(stats.labeled, 4);
  assert.strictEqual(stats.unlabeled, 0);
  assert.strictEqual(stats.correct, 1);
  assert.strictEqual(stats.wrong, 2);
  assert.strictEqual(stats.unsure, 1);
  assert.strictEqual(stats.decisive, 3);
  assert.ok(Math.abs(stats.accuracy - (1 / 3)) < 0.000001);
  assert.strictEqual(stats.falsePositives, 1);
  assert.strictEqual(stats.falseNegatives, 1);
  assert.strictEqual(stats.truePositives, 0);
  assert.strictEqual(stats.trueNegatives, 1);
  assert.strictEqual(stats.falsePositiveRate, 0.5);
  assert.strictEqual(stats.falseNegativeRate, 1);
  assert.strictEqual(stats.byVerdict.likely_ai_edited.wrong, 1);
  assert.strictEqual(stats.bySource.dashboard.labeled, 4);

  const wrongOnly = await call('GET', '/api/admin/training?filter=wrong',
    { cookie: ac });
  assert.strictEqual(wrongOnly.data.checks.length, 2);
  assert.ok(wrongOnly.data.checks.every((c) => c.feedback.label === 'wrong'));

  const jsonExport = await call('GET', '/api/admin/training/export?format=json',
    { cookie: ac });
  assert.strictEqual(jsonExport.status, 200);
  assert.match(jsonExport.headers.get('content-disposition') || '',
    /nautilus-training-\d{4}-\d{2}-\d{2}\.json/);
  assert.strictEqual(jsonExport.data.count, 4);
  assert.match(jsonExport.data.note, /does not store photos/);
  const exportedEdited = jsonExport.data.checks.find(
    (c) => c.claimContext === 'case-edited-wrong');
  assert.strictEqual(exportedEdited.feedbackLabel, 'wrong');
  assert.deepStrictEqual(exportedEdited.evidence, ['Garbled text on the seal.']);
  assert.ok(!('email' in exportedEdited), 'export omits account email');
  assert.ok(!JSON.stringify(jsonExport.data).includes('imageBase64'));
  assert.ok(!JSON.stringify(jsonExport.data).includes('admin@example.com'));

  const csvExport = await call('GET', '/api/admin/training/export?format=csv',
    { cookie: ac });
  assert.strictEqual(csvExport.status, 200);
  assert.match(csvExport.headers.get('content-type') || '', /text\/csv/);
  assert.ok(csvExport.text.startsWith(
    'check_id,created_at,verdict,risk,source,ticket_id'));
  assert.ok(csvExport.text.includes('"case-edited-wrong"'));
  assert.ok(csvExport.text.includes('"\'=SUM(A1:A2), ""quoted"" note"'),
    'CSV escapes quotes and spreadsheet formulas');
  assert.ok(!csvExport.text.includes('imageBase64'));

  const invalid = await call(
    'POST',
    '/api/admin/training/' + encodeURIComponent(checkIds['case-real-correct']) + '/feedback',
    { cookie: ac, body: { label: 'maybe' } });
  assert.strictEqual(invalid.status, 400);
  const missing = await call('POST', '/api/admin/training/nope/feedback', {
    cookie: ac, body: { label: 'correct' },
  });
  assert.strictEqual(missing.status, 404);
  const badFormat = await call('GET', '/api/admin/training/export?format=xml',
    { cookie: ac });
  assert.strictEqual(badFormat.status, 400);

  const cleared = await call(
    'POST',
    '/api/admin/training/' + encodeURIComponent(checkIds['case-uncertain-unsure']) + '/feedback',
    { cookie: ac, body: { label: 'clear', note: '' } });
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.data.check.feedback, null);
  assert.strictEqual(cleared.data.stats.labeled, 3);
  assert.strictEqual(cleared.data.stats.unlabeled, 1);
  const afterClear = await call('GET', '/api/admin/training/export?format=json',
    { cookie: ac });
  assert.strictEqual(afterClear.data.count, 3);
});
