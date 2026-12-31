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
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('admin page separates Training from Customer feedback', () => {
  const html = read('public/admin.html');
  for (const line of [
    'data-nav="training"',
    'data-section="training"',
    'id="training-stats"',
    'id="training-filter"',
    'id="training-list"',
    '/api/admin/training/export?format=json',
    '/api/admin/training/export?format=csv',
    'data-review-label',
    'data-nav="customer-feedback"',
    'data-section="customer-feedback"',
    'id="customer-feedback-stats"',
    'id="customer-feedback-filter"',
    'id="customer-feedback-list"',
    '/api/admin/customer-feedback/export?format=json',
    '/api/admin/customer-feedback/export?format=csv',
    'value="reported_wrong"',
    'Your uploads only, scored on their own.',
    'Reports and regular checks.',
    'id="training-upload-file"',
    'id="training-upload-truth"',
    'value="ai_generated"',
    'value="ai_edited"',
    'id="training-upload-claim"',
    'id="training-upload-run"',
    '/api/admin/training/upload',
    'id="training-clear-my"',
    'Clear my training checks',
    '/api/admin/training/clear-my-training-checks',
    "deletes only your training checks and the feedback on them",
    "Your dashboard, API, and Gorgias checks stay",
    "Other customers' checks and feedback stay",
    'Train with your own photo',
    'Does not use plan checks.',
    'Photos are not stored.',
    'open the ticket to see the photo',
    'c.ticketUrl',
    'rel="noopener noreferrer"',
    'False positives',
  ]) assert.ok(html.includes(line), line);
  assert.ok(!html.includes('\u2014'), 'no em dash');
  // Blank-admin guard: a section shows before the rest of the script
  // runs, hash changes route, and Add customer is wired once.
  assert.ok(html.includes(
    'window.addEventListener("hashchange", function(){\n' +
    '    showSection(location.hash.replace("#", ""), false);\n  });'));
  assert.ok(html.includes(
    '$("add-customer-btn").addEventListener("click", openAddCustomer);'));
  assert.ok(html.indexOf('showSection(location.hash.replace("#", ""), false);') <
    html.indexOf('function openDrawer'));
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
    if (text.includes('train-category-miss')) {
      verdict = {
        verdict: 'likely_ai_generated', riskScore: 88,
        summary: 'Whole photo looks generated.',
        evidenceSignals: ['Texture looks synthesized.'],
      };
    } else if (text.includes('train-false-negative')) {
      verdict = {
        verdict: 'likely_real', riskScore: 9, summary: 'Looks real.',
        evidenceSignals: ['No edit signs found.'],
      };
    } else if (text.includes('train-real-correct') ||
        text.includes('case-real-correct')) {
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

  const call = async (method, apiPath, { cookie, body, headers } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(headers || {}),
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
    await enableAuthenticator(call, r.cookie, email);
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
  assert.strictEqual((await call('GET', '/api/admin/customer-feedback')).status, 401);
  assert.strictEqual((await call('GET', '/api/admin/customer-feedback',
    { cookie: free.cookie })).status, 403);
  assert.strictEqual((await call('POST', '/api/admin/customer-feedback/123/feedback', {
    cookie: free.cookie, body: { label: 'correct' },
  })).status, 403);
  assert.strictEqual((await call('GET', '/api/admin/customer-feedback/export?format=json',
    { cookie: free.cookie })).status, 403);
  assert.strictEqual((await call('POST', '/api/admin/training/upload', {
    body: { imageBase64, mimeType: 'image/jpeg', groundTruth: 'real' },
  })).status, 401);
  assert.strictEqual((await call('POST', '/api/admin/training/upload', {
    cookie: free.cookie,
    body: { imageBase64, mimeType: 'image/jpeg', groundTruth: 'real' },
  })).status, 403);
  assert.strictEqual((await call('POST', '/api/admin/training/clear-my-training-checks', {
    body: { confirm: true },
  })).status, 401);
  assert.strictEqual((await call('POST', '/api/admin/training/clear-my-training-checks', {
    cookie: free.cookie, body: { confirm: true },
  })).status, 403);
  assert.strictEqual((await call('POST', '/api/admin/training/clear-all-checks', {
    body: { confirm: true },
  })).status, 404, 'all-users clear endpoint is gone');
  assert.strictEqual((await call('POST', '/api/admin/training/clear-my-checks', {
    body: { confirm: true },
  })).status, 404, 'broad own-checks clear endpoint is gone');

  const admin = await signup('admin@example.com');
  const ac = admin.cookie;
  // Dashboard integrations follow the plan even for the site admin,
  // so this test account needs a paid plan for the Gorgias/API part.
  const adminUpgrade = await call(
    'POST', '/api/admin/users/' + admin.data.user.id + '/plan',
    { cookie: ac, body: { plan: 'starter' } });
  assert.strictEqual(adminUpgrade.status, 200);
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

  const trainingInitial = await call('GET', '/api/admin/training?filter=all',
    { cookie: ac });
  assert.strictEqual(trainingInitial.status, 200);
  assert.strictEqual(trainingInitial.data.scope, 'training');
  assert.strictEqual(trainingInitial.data.checks.length, 0,
    'dashboard checks do not enter Training');
  assert.strictEqual(trainingInitial.data.stats.totalChecks, 0);
  const initial = await call('GET', '/api/admin/customer-feedback?filter=unlabeled',
    { cookie: ac });
  assert.strictEqual(initial.status, 200);
  assert.strictEqual(initial.data.scope, 'customer');
  assert.strictEqual(initial.data.checks.length, 4);
  assert.strictEqual(initial.data.stats.totalChecks, 4);
  assert.strictEqual(initial.data.stats.unlabeled, 4);
  assert.strictEqual(initial.data.stats.accuracy, null);
  const edited = initial.data.checks.find(
    (c) => c.claimContext === 'case-edited-wrong');
  assert.strictEqual(edited.verdict, 'likely_ai_edited');
  assert.strictEqual(edited.risk, 90);
  assert.strictEqual(edited.source, 'dashboard');
  assert.strictEqual(edited.evidence.length, 1);
  assert.strictEqual(edited.evidence[0], 'Garbled text on the seal.');
  assert.ok(!('photoSource' in edited), 'photo source checker removed');
  assert.strictEqual(edited.feedback, null);
  assert.strictEqual(edited.ticketUrl, null, 'no ticket, no link');

  const label = async (claimContext, feedbackLabel, note) => {
    const r = await call(
      'POST',
      '/api/admin/customer-feedback/' + encodeURIComponent(checkIds[claimContext]) + '/feedback',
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

  const wrongOnly = await call('GET', '/api/admin/customer-feedback?filter=wrong',
    { cookie: ac });
  assert.strictEqual(wrongOnly.data.checks.length, 2);
  assert.ok(wrongOnly.data.checks.every((c) => c.feedback.label === 'wrong'));

  const jsonExport = await call('GET', '/api/admin/customer-feedback/export?format=json',
    { cookie: ac });
  assert.strictEqual(jsonExport.status, 200);
  assert.match(jsonExport.headers.get('content-disposition') || '',
    /nautilus-customer-feedback-\d{4}-\d{2}-\d{2}\.json/);
  assert.strictEqual(jsonExport.data.count, 4);
  assert.match(jsonExport.data.note, /does not store photos/);
  const exportedEdited = jsonExport.data.checks.find(
    (c) => c.claimContext === 'case-edited-wrong');
  assert.strictEqual(exportedEdited.feedbackLabel, 'wrong');
  assert.strictEqual(exportedEdited.evidence.length, 1);
  assert.strictEqual(exportedEdited.evidence[0], 'Garbled text on the seal.');
  assert.ok(!('photoSource' in exportedEdited),
    'photo source checker removed from exports');
  assert.ok(!('email' in exportedEdited), 'export omits account email');
  assert.ok(!JSON.stringify(jsonExport.data).includes('imageBase64'));
  assert.ok(!JSON.stringify(jsonExport.data).includes('admin@example.com'));

  const csvExport = await call('GET', '/api/admin/customer-feedback/export?format=csv',
    { cookie: ac });
  assert.strictEqual(csvExport.status, 200);
  assert.match(csvExport.headers.get('content-type') || '', /text\/csv/);
  assert.ok(csvExport.text.startsWith(
    'check_id,created_at,verdict,risk,source,ground_truth,ticket_id'));
  assert.ok(csvExport.text.includes('"case-edited-wrong"'));
  assert.ok(csvExport.text.includes('"\'=SUM(A1:A2), ""quoted"" note"'),
    'CSV escapes quotes and spreadsheet formulas');
  assert.ok(!csvExport.text.includes('imageBase64'));

  const crossScope = await call(
    'POST',
    '/api/admin/training/' + encodeURIComponent(checkIds['case-real-correct']) + '/feedback',
    { cookie: ac, body: { label: 'correct' } });
  assert.strictEqual(crossScope.status, 404,
    'customer checks cannot be labeled through Training');
  const invalid = await call(
    'POST',
    '/api/admin/customer-feedback/' + encodeURIComponent(checkIds['case-real-correct']) + '/feedback',
    { cookie: ac, body: { label: 'maybe' } });
  assert.strictEqual(invalid.status, 400);
  const missing = await call('POST', '/api/admin/customer-feedback/nope/feedback', {
    cookie: ac, body: { label: 'correct' },
  });
  assert.strictEqual(missing.status, 404);
  const badFormat = await call('GET', '/api/admin/customer-feedback/export?format=xml',
    { cookie: ac });
  assert.strictEqual(badFormat.status, 400);

  const cleared = await call(
    'POST',
    '/api/admin/customer-feedback/' + encodeURIComponent(checkIds['case-uncertain-unsure']) + '/feedback',
    { cookie: ac, body: { label: 'clear', note: '' } });
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.data.check.feedback, null);
  assert.strictEqual(cleared.data.stats.labeled, 3);
  assert.strictEqual(cleared.data.stats.unlabeled, 1);
  const afterClear = await call('GET', '/api/admin/customer-feedback/export?format=json',
    { cookie: ac });
  assert.strictEqual(afterClear.data.count, 3);

  // A Gorgias ticket check links back to the ticket, where the photo
  // lives. Nautilus stores no copy of the photo.
  const savedConn = await call('POST', '/api/integrations/gorgias', {
    cookie: ac,
    body: {
      subdomain: 'ghost-test',
      email: 'agent@example.com',
      apiKey: 'test-gorgias-key-123456',
    },
  });
  assert.strictEqual(savedConn.status, 200);
  const createdKey = await call('POST', '/api/keys', {
    cookie: ac, body: { name: 'Training link test' },
  });
  assert.strictEqual(createdKey.status, 201);
  const ticketCheck = await call('POST', '/api/v1/check', {
    headers: { Authorization: 'Bearer ' + createdKey.data.key },
    body: {
      imageBase64, mimeType: 'image/jpeg',
      claim: 'case-ticket-link damaged tub',
      ticket_id: '482459766',
    },
  });
  assert.strictEqual(ticketCheck.status, 200);
  const withTicket = await call('GET', '/api/admin/customer-feedback?filter=all',
    { cookie: ac });
  const linked = withTicket.data.checks.find(
    (c) => c.claimContext === 'case-ticket-link damaged tub');
  assert.ok(linked, 'ticket check listed');
  assert.strictEqual(linked.ticketId, '482459766');
  assert.strictEqual(linked.ticketUrl,
    'https://ghost-test.gorgias.com/app/tickets/482459766');
  const dashboardRow = withTicket.data.checks.find(
    (c) => c.claimContext === 'case-real-correct');
  assert.strictEqual(dashboardRow.ticketUrl, null,
    'subdomain alone does not invent a ticket link');

  const linkedLabel = await call(
    'POST',
    '/api/admin/customer-feedback/' + encodeURIComponent(linked.id) + '/feedback',
    { cookie: ac, body: { label: 'correct', note: 'Checked in ticket.' } });
  assert.strictEqual(linkedLabel.status, 200);
  assert.strictEqual(linkedLabel.data.check.ticketUrl,
    'https://ghost-test.gorgias.com/app/tickets/482459766');
  const linkedExport = await call(
    'GET', '/api/admin/customer-feedback/export?format=json', { cookie: ac });
  const exportedLinked = linkedExport.data.checks.find(
    (c) => c.ticketId === '482459766');
  assert.strictEqual(exportedLinked.ticketUrl,
    'https://ghost-test.gorgias.com/app/tickets/482459766');
  const linkedCsv = await call(
    'GET', '/api/admin/customer-feedback/export?format=csv', { cookie: ac });
  assert.ok(linkedCsv.text.includes('ticket_url'));
  assert.ok(linkedCsv.text.includes(
    '"https://ghost-test.gorgias.com/app/tickets/482459766"'));

  // Admin training uploads: known ground truth, auto correct/wrong,
  // source training, and no plan usage consumed.
  const usageBefore = await call('GET', '/api/dashboard', { cookie: ac });
  assert.strictEqual(usageBefore.data.usage.used, 5,
    'four dashboard checks plus one API check');
  const badTruth = await call('POST', '/api/admin/training/upload', {
    cookie: ac,
    body: { imageBase64, mimeType: 'image/jpeg', groundTruth: 'maybe' },
  });
  assert.strictEqual(badTruth.status, 400);
  const upload = async (groundTruth, claimContext) => {
    const r = await call('POST', '/api/admin/training/upload', {
      cookie: ac,
      body: {
        imageBase64, mimeType: 'image/jpeg', groundTruth, claimContext,
        note: 'Admin supplied training photo.',
      },
    });
    assert.strictEqual(r.status, 201, claimContext);
    assert.strictEqual(r.data.check.source, 'training');
    assert.strictEqual(r.data.check.groundTruth, groundTruth);
    assert.strictEqual(r.data.usage.used, 5,
      'training upload does not consume plan checks');
    assert.ok(!JSON.stringify(r.data.check).includes('imageBase64'));
    return r;
  };
  const trainReal = await upload('real', 'train-real-correct damaged tub');
  assert.strictEqual(trainReal.data.outcome, 'correct');
  assert.strictEqual(trainReal.data.expectedVerdict, 'likely_real');
  assert.strictEqual(trainReal.data.check.feedback.label, 'correct');
  assert.match(trainReal.data.check.feedback.note, /Ground truth: Real/);
  const trainMiss = await upload('ai_edited', 'train-category-miss damaged tub');
  assert.strictEqual(trainMiss.data.result.verdict, 'likely_ai_generated');
  assert.strictEqual(trainMiss.data.outcome, 'wrong',
    'generated verdict on edited photo is a category miss');
  assert.strictEqual(trainMiss.data.check.feedback.label, 'wrong');
  const trainFn = await upload('ai_generated', 'train-false-negative damaged tub');
  assert.strictEqual(trainFn.data.outcome, 'wrong');
  const trainStats = trainFn.data.stats;
  assert.strictEqual(trainStats.scope, 'training');
  assert.strictEqual(trainStats.totalChecks, 3,
    'customer checks do not enter training stats');
  assert.strictEqual(trainStats.trainingChecks, 3);
  assert.deepStrictEqual(trainStats.sourceTotals, { training: 3 });
  assert.strictEqual(trainStats.bySource.training.labeled, 3);
  assert.strictEqual(trainStats.bySource.training.correct, 1);
  assert.strictEqual(trainStats.bySource.training.wrong, 2);
  assert.strictEqual(trainStats.correct, 1);
  assert.strictEqual(trainStats.wrong, 2);
  assert.ok(Math.abs(trainStats.accuracy - (1 / 3)) < 0.000001);
  assert.strictEqual(trainStats.falsePositives, 0,
    'category miss is not a false positive');
  assert.strictEqual(trainStats.falseNegatives, 1);
  assert.strictEqual(trainStats.userFeedback, 0);
  const customerDuringTraining = await call(
    'GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  assert.strictEqual(customerDuringTraining.data.stats.totalChecks, 5);
  assert.ok(customerDuringTraining.data.checks.every(
    (c) => c.source !== 'training'),
    'training uploads do not enter Customer feedback');
  const crossScopeCustomer = await call(
    'POST',
    '/api/admin/customer-feedback/' + encodeURIComponent(trainReal.data.check.id) + '/feedback',
    { cookie: ac, body: { label: 'wrong' } });
  assert.strictEqual(crossScopeCustomer.status, 404,
    'training checks cannot be labeled through Customer feedback');
  const usageAfter = await call('GET', '/api/dashboard', { cookie: ac });
  assert.strictEqual(usageAfter.data.usage.used, 5);
  const trainExport = await call(
    'GET', '/api/admin/training/export?format=json', { cookie: ac });
  assert.strictEqual(trainExport.data.count, 3,
    'training export holds training uploads only');
  assert.ok(trainExport.data.checks.every((c) => c.source === 'training'));
  const exportedTrain = trainExport.data.checks.find(
    (c) => c.claimContext === 'train-category-miss damaged tub');
  assert.strictEqual(exportedTrain.source, 'training');
  assert.strictEqual(exportedTrain.groundTruth, 'ai_edited');
  assert.strictEqual(exportedTrain.feedbackLabel, 'wrong');
  assert.ok(!JSON.stringify(trainExport.data).includes('imageBase64'));
  const trainCsv = await call(
    'GET', '/api/admin/training/export?format=csv', { cookie: ac });
  assert.ok(trainCsv.text.includes('ground_truth'));
  assert.ok(trainCsv.text.includes('"ai_edited"'));

  // Clear my training checks removes only the admin's own
  // training-source checks and feedback. His dashboard and API
  // checks stay, and another customer's check, feedback, account,
  // and plan stay untouched.
  const otherCheck = await call('POST', '/api/analyze', {
    cookie: free.cookie,
    body: {
      imageBase64, mimeType: 'image/jpeg',
      claimContext: 'case-other-user-preserved damaged tub',
    },
  });
  assert.strictEqual(otherCheck.status, 200);
  const otherId = otherCheck.data.check.id;
  const otherReport = await call(
    'POST',
    '/api/checks/' + encodeURIComponent(otherId) + '/feedback',
    { cookie: free.cookie, body: { label: 'wrong', note: 'Keep my report.' } });
  assert.strictEqual(otherReport.status, 200);
  const otherLabel = await call(
    'POST',
    '/api/admin/customer-feedback/' + encodeURIComponent(otherId) + '/feedback',
    { cookie: ac, body: { label: 'correct', note: 'Keep this label too.' } });
  assert.strictEqual(otherLabel.status, 200);
  const customerReport = await call(
    'POST',
    '/api/checks/' + encodeURIComponent(checkIds['case-uncertain-unsure']) + '/feedback',
    { cookie: ac, body: { label: 'wrong', note: 'Dashboard report stays.' } });
  assert.strictEqual(customerReport.status, 200);
  const unconfirmedClear = await call(
    'POST', '/api/admin/training/clear-my-training-checks',
    { cookie: ac, body: {} });
  assert.strictEqual(unconfirmedClear.status, 400);
  const beforeClear = await call('GET', '/api/admin/training?filter=all',
    { cookie: ac });
  assert.strictEqual(beforeClear.data.stats.totalChecks, 3,
    'missing confirm deletes nothing');
  assert.strictEqual(beforeClear.data.stats.trainingChecks, 3);
  const customerBeforeClear = await call(
    'GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  assert.strictEqual(customerBeforeClear.data.stats.totalChecks, 6);
  const overviewBefore = await call('GET', '/api/admin/overview',
    { cookie: ac });
  assert.strictEqual(overviewBefore.data.totals.users, 2);
  assert.strictEqual(overviewBefore.data.totals.checksAllTime, 9);
  const plansBefore = Object.fromEntries(
    overviewBefore.data.users.map((u) => [u.email, [u.plan, u.checksLimit]]));
  const dashBefore = await call('GET', '/api/dashboard', { cookie: ac });
  assert.strictEqual(dashBefore.data.usage.used, 5);
  assert.strictEqual(dashBefore.data.checks.length, 8,
    'admin dashboard, API, and training checks before clear');

  const clearedMine = await call(
    'POST', '/api/admin/training/clear-my-training-checks',
    { cookie: ac, body: { confirm: true } });
  assert.strictEqual(clearedMine.status, 200);
  assert.strictEqual(clearedMine.data.deletedChecks, 3,
    'only admin training checks deleted');
  assert.strictEqual(clearedMine.data.deletedAdminFeedback, 3);
  assert.strictEqual(clearedMine.data.deletedUserFeedback, 0);
  assert.strictEqual(clearedMine.data.deletedFeedback, 3);
  const reset = clearedMine.data.stats;
  assert.strictEqual(reset.scope, 'training');
  assert.strictEqual(reset.totalChecks, 0);
  assert.strictEqual(reset.trainingChecks, 0);
  assert.strictEqual(reset.labeled, 0);
  assert.strictEqual(reset.unlabeled, 0);
  assert.strictEqual(reset.correct, 0);
  assert.strictEqual(reset.wrong, 0);
  assert.strictEqual(reset.accuracy, null);
  assert.deepStrictEqual(reset.sourceTotals, {});
  const customerReset = await call(
    'GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  const customerStats = customerReset.data.stats;
  assert.strictEqual(customerStats.totalChecks, 6,
    'admin dashboard and API checks plus other customer check stay');
  assert.strictEqual(customerStats.labeled, 6);
  assert.strictEqual(customerStats.unlabeled, 0);
  assert.strictEqual(customerStats.correct, 3);
  assert.strictEqual(customerStats.wrong, 3);
  assert.strictEqual(customerStats.unsure, 0);
  assert.strictEqual(customerStats.decisive, 6);
  assert.strictEqual(customerStats.accuracy, 0.5);
  assert.strictEqual(customerStats.falsePositives, 1);
  assert.strictEqual(customerStats.falseNegatives, 1);
  assert.strictEqual(customerStats.userFeedback, 2);
  assert.deepStrictEqual(customerStats.sourceTotals, { dashboard: 5, api: 1 });

  const trainingAfterClear = await call(
    'GET', '/api/admin/training?filter=all', { cookie: ac });
  assert.strictEqual(trainingAfterClear.data.checks.length, 0);
  const afterClearMine = await call(
    'GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  assert.strictEqual(afterClearMine.data.checks.length, 6);
  assert.ok(afterClearMine.data.checks.every(
    (c) => c.source !== 'training'), 'no training checks remain');
  const keptClaims = afterClearMine.data.checks.map((c) => c.claimContext);
  for (const claim of [
    'case-real-correct',
    'case-edited-wrong',
    'case-real-wrong',
    'case-uncertain-unsure',
    'case-ticket-link damaged tub',
    'case-other-user-preserved damaged tub',
  ]) assert.ok(keptClaims.includes(claim), claim + ' preserved');
  const keptOther = afterClearMine.data.checks.find(
    (c) => c.claimContext === 'case-other-user-preserved damaged tub');
  assert.strictEqual(keptOther.feedback.label, 'correct');
  assert.strictEqual(keptOther.userFeedback.label, 'wrong');
  assert.strictEqual(keptOther.userFeedback.note, 'Keep my report.');
  const keptDashboard = afterClearMine.data.checks.find(
    (c) => c.claimContext === 'case-uncertain-unsure');
  assert.strictEqual(keptDashboard.userFeedback.label, 'wrong');
  assert.strictEqual(keptDashboard.userFeedback.note,
    'Dashboard report stays.');
  const keptApi = afterClearMine.data.checks.find(
    (c) => c.claimContext === 'case-ticket-link damaged tub');
  assert.strictEqual(keptApi.source, 'api');
  assert.strictEqual(keptApi.feedback.label, 'correct');
  const trainingExportAfterClear = await call(
    'GET', '/api/admin/training/export?format=json', { cookie: ac });
  assert.strictEqual(trainingExportAfterClear.data.count, 0);
  const exportAfterClear = await call(
    'GET', '/api/admin/customer-feedback/export?format=json', { cookie: ac });
  assert.strictEqual(exportAfterClear.data.count, 6);
  assert.ok(exportAfterClear.data.checks.every(
    (c) => c.source !== 'training'), 'training rows leave export');
  assert.ok(exportAfterClear.data.checks.some(
    (c) => c.claimContext === 'case-other-user-preserved damaged tub'));

  // Accounts, plans, admin usage, and non-training history untouched.
  const overviewAfter = await call('GET', '/api/admin/overview',
    { cookie: ac });
  assert.strictEqual(overviewAfter.data.totals.users, 2);
  assert.strictEqual(overviewAfter.data.totals.checksAllTime, 6);
  assert.strictEqual(overviewAfter.data.totals.checksThisMonth, 6);
  assert.deepStrictEqual(
    Object.fromEntries(overviewAfter.data.users.map(
      (u) => [u.email, [u.plan, u.checksLimit]])),
    plansBefore, 'plans and limits unchanged');
  const dashAfter = await call('GET', '/api/dashboard', { cookie: ac });
  assert.strictEqual(dashAfter.status, 200);
  assert.strictEqual(dashAfter.data.user.email, 'admin@example.com');
  assert.strictEqual(dashAfter.data.user.plan, dashBefore.data.user.plan);
  assert.strictEqual(dashAfter.data.user.checksLimit,
    dashBefore.data.user.checksLimit);
  assert.strictEqual(dashAfter.data.usage.used, 5,
    'admin dashboard and API usage preserved');
  assert.strictEqual(dashAfter.data.checks.length, 5,
    'admin dashboard and API checks preserved');
  assert.ok(dashAfter.data.checks.every((c) => c.source !== 'training'));
  const freeDash = await call('GET', '/api/dashboard',
    { cookie: free.cookie });
  assert.strictEqual(freeDash.status, 200, 'customer account still works');
  assert.strictEqual(freeDash.data.checks.length, 1,
    'other customer check preserved');
  assert.strictEqual(freeDash.data.checks[0].claimContext,
    'case-other-user-preserved damaged tub');
  assert.strictEqual(freeDash.data.checks[0].feedback.label, 'wrong');
  assert.strictEqual(freeDash.data.usage.used, 1);

  const clearedAgain = await call(
    'POST', '/api/admin/training/clear-my-training-checks',
    { cookie: ac, body: { confirm: true } });
  assert.strictEqual(clearedAgain.status, 200);
  assert.strictEqual(clearedAgain.data.deletedChecks, 0);
  assert.strictEqual(clearedAgain.data.deletedFeedback, 0);
  assert.strictEqual(clearedAgain.data.stats.totalChecks, 0,
    'repeat clear keeps training empty');
  const customerAfterRepeat = await call(
    'GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  assert.strictEqual(customerAfterRepeat.data.stats.totalChecks, 6,
    'repeat clear preserves admin non-training and other customer checks');
});
