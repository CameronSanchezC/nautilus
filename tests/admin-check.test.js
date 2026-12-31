// Admin Check photo tests. Run: node --test tests/admin-check.test.js
// Full checker from admin, outside Training: no label, source admin,
// no plan usage, no customer history/feedback/training entry.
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

test('admin page has Scan photo outside Training', () => {
  const html = read('public/admin.html');
  for (const line of [
    'data-nav="check-photo"',
    'data-section="check-photo"',
    'Scan a photo.',
    'Outside Training, no label needed.',
    'id="admin-check-file"',
    'id="admin-check-claim"',
    'Claim (optional)',
    'id="admin-check-run"',
    'Scan this photo',
    '/api/admin/check',
    'Shown only with this result. Nautilus does not save the photo.',
    'Estimated saved:',
    'Reply draft',
    'Copy reply',
    'admin: "Admin"',
    '"Date","Email","Source","Verdict","Risk","Claim"',
  ]) assert.ok(html.includes(line), line);
  assert.ok(!html.includes('\u2014'), 'no em dash');
  assert.ok(html.indexOf('data-nav="check-photo"') <
    html.indexOf('data-nav="checks"'), 'Scan photo before Scans');
  assert.ok(html.indexOf('data-section="check-photo"') <
    html.indexOf('data-section="training"'), 'section outside Training');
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

test('admin scan API is admin-only and stays out of usage/history', async (t) => {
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
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        verdict: 'likely_ai_edited', riskScore: 91,
        summary: 'Damage looks added.',
        evidenceSignals: ['Garbled text on the label.'],
        textFindings: [], claimRegion: '',
        recommendedNextStep: 'Ask for another photo.',
        customerReply: 'Thanks for sending this over. Could you share one more photo?',
      }) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-admin-check-test-'));
  const appPort = 25000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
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
    try { data = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    return {
      status: res.status, data, text,
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Test', company: 'Store' },
    });
    assert.strictEqual(r.status, 201, email);
    await enableAuthenticator(call, r.cookie, email);
    return r;
  };

  assert.strictEqual((await call('POST', '/api/admin/check', {
    body: { imageBase64, mimeType: 'image/jpeg' },
  })).status, 401);
  const free = await signup('free@example.com');
  assert.strictEqual((await call('POST', '/api/admin/check', {
    cookie: free.cookie,
    body: { imageBase64, mimeType: 'image/jpeg' },
  })).status, 403);

  const admin = await signup('admin@example.com');
  const ac = admin.cookie;
  // Money saved set, so the flagged admin check shows the estimate.
  const savings = await call('POST', '/api/account/savings', {
    cookie: ac, body: { avgReplacementCost: 60 },
  });
  assert.strictEqual(savings.status, 200, JSON.stringify(savings.data));

  const before = await call('GET', '/api/dashboard', { cookie: ac });
  assert.strictEqual(before.status, 200);
  const usedBefore = before.data.usage.used;
  const historyBefore = (before.data.checks || []).length;

  const checked = await call('POST', '/api/admin/check', {
    cookie: ac,
    body: {
      imageBase64, mimeType: 'image/jpeg',
      claimContext: 'customer says the candle arrived cracked',
    },
  });
  assert.strictEqual(checked.status, 201, JSON.stringify(checked.data));
  assert.strictEqual(checked.data.result.verdict, 'likely_ai_edited');
  assert.strictEqual(checked.data.result.riskScore, 91);
  assert.ok(checked.data.result.evidenceSignals.length >= 1);
  assert.ok(checked.data.result.customerReply.includes('one more photo'));
  assert.strictEqual(checked.data.check.source, 'admin');
  assert.strictEqual(checked.data.estimatedSaved, 60);
  assert.strictEqual(checked.data.usage.used, usedBefore,
    'admin scan does not consume plan scans');

  // Claim is optional.
  const noClaim = await call('POST', '/api/admin/check', {
    cookie: ac, body: { imageBase64, mimeType: 'image/jpeg' },
  });
  assert.strictEqual(noClaim.status, 201);
  assert.strictEqual(noClaim.data.usage.used, usedBefore);

  const after = await call('GET', '/api/dashboard', { cookie: ac });
  assert.strictEqual(after.data.usage.used, usedBefore);
  assert.strictEqual((after.data.checks || []).length, historyBefore,
    'admin scans stay out of customer history');
  assert.ok((after.data.checks || []).every((c) => c.source !== 'admin'));
  if (after.data.savings) {
    assert.strictEqual(after.data.savings.flaggedAllTime, 0,
      'admin scans stay out of money-saved counts');
  }

  const training = await call('GET', '/api/admin/training?filter=all',
    { cookie: ac });
  assert.strictEqual(training.data.checks.length, 0,
    'admin scans do not enter Training');
  const feedback = await call('GET', '/api/admin/customer-feedback?filter=all',
    { cookie: ac });
  assert.ok(feedback.data.checks.every((c) => c.source !== 'admin'),
    'admin scans do not enter Customer feedback');

  const overview = await call('GET', '/api/admin/overview', { cookie: ac });
  assert.strictEqual(overview.status, 200);
  const adminRows = (overview.data.recentChecks || [])
    .filter((c) => c.source === 'admin');
  assert.strictEqual(adminRows.length, 2,
    'admin scans show in the admin Scans list with source admin');
});
