// Dashboard user verdict feedback tests.
// Run: node --test tests/user-feedback.test.js
// Own checks only, stored for admin Customer feedback, no email sent.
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

test('dashboard and admin pages expose user feedback controls', () => {
  const dash = read('public/dashboard.html');
  for (const line of [
    'Was this verdict right?',
    'data-user-feedback="correct"',
    'data-user-feedback="wrong"',
    'Wrong, report error',
    'Optional note: what should we know?',
    '"/api/checks/" + encodeURIComponent(c.id) + "/feedback"',
    'feedbackHtml(c)',
    'feedbackHtml(check)',
    'renderVerdict(res.d.result, res.d.check)',
    '<th>Feedback</th>',
    'Reported wrong',
    'Marked correct',
  ]) assert.ok(dash.includes(line), line);
  assert.ok(!dash.includes('\u2014'), 'dashboard: no em dash');

  const admin = read('public/admin.html');
  for (const line of [
    'User feedback',
    'c.userFeedback',
    'uf.reportedBy',
    'user reports',
    'Reports and regular checks. Photos are not stored.',
    'data-section="customer-feedback"',
    'Your uploads only, scored on their own.',
    'Open Gorgias ticket to view photo',
    'id="training-upload-run"',
  ]) assert.ok(admin.includes(line), line);
  assert.ok(!admin.includes('\u2014'), 'admin: no em dash');

  const server = read('server.js');
  assert.ok(server.includes('No email is sent to anyone.'));
  const feedbackHandler = server.slice(
    server.indexOf('async function handleCheckFeedback'),
    server.indexOf('async function handleAnalyze'));
  assert.ok(feedbackHandler.length > 0, 'feedback handler found');
  assert.ok(!/sendTemplateEmail|emailService|sendMail|nodemailer/i.test(feedbackHandler),
    'feedback path sends no email');
  assert.ok(!server.includes('\u2014'), 'server: no em dash');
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

test('user feedback is own-check only and visible in Customer feedback, not Training', async (t) => {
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
    const edited = text.includes('user-wrong-case');
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        verdict: edited ? 'likely_ai_edited' : 'likely_real',
        riskScore: edited ? 90 : 8,
        summary: edited ? 'Damage looks added.' : 'Looks real.',
        evidenceSignals: [edited ? 'Garbled text.' : 'Clean text.'],
        textFindings: [],
        claimRegion: '',
        areasToZoom: [],
        recommendedNextStep: 'Ask for another photo.',
        customerReply: '',
      }) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-user-feedback-'));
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
    try { data = text ? JSON.parse(text) : {}; } catch { /* CSV */ }
    return {
      status: res.status,
      data,
      text,
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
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
    assert.strictEqual(r.status, 200, claimContext);
    assert.strictEqual(r.data.check.feedback, null);
    return r.data.check;
  };
  const feedback = (cookie, id, label, note) => call(
    'POST', '/api/checks/' + encodeURIComponent(id) + '/feedback',
    { cookie, body: { label, note } });

  const ac = await signup('admin@example.com');
  const aCookie = await signup('a@example.com');
  const bCookie = await signup('b@example.com');
  const aCheck = await check(aCookie, 'user-wrong-case damaged tub');
  const bCheck = await check(bCookie, 'user-correct-case damaged tub');

  // Auth, ownership, and label validation.
  assert.strictEqual((await feedback(undefined, aCheck.id, 'wrong')).status, 401);
  assert.strictEqual((await feedback(bCookie, aCheck.id, 'wrong')).status, 404,
    'another user cannot report on this check');
  assert.strictEqual((await feedback(aCookie, 'nope', 'wrong')).status, 404);
  assert.strictEqual((await feedback(aCookie, aCheck.id, 'unsure')).status, 400,
    'users report correct or wrong only');

  const reported = await feedback(aCookie, aCheck.id, 'wrong',
    'Photo was real, seal text is printed that way.');
  assert.strictEqual(reported.status, 200);
  assert.strictEqual(reported.data.check.feedback.label, 'wrong');
  assert.match(reported.data.check.feedback.note, /seal text/);

  const aDash = await call('GET', '/api/dashboard', { cookie: aCookie });
  assert.strictEqual(aDash.data.checks[0].feedback.label, 'wrong',
    'history carries the saved report');

  const trainingEmpty = await call('GET', '/api/admin/training?filter=all',
    { cookie: ac });
  assert.strictEqual(trainingEmpty.data.checks.length, 0,
    'user reports do not enter Training');
  assert.strictEqual(trainingEmpty.data.stats.totalChecks, 0);
  let training = await call(
    'GET', '/api/admin/customer-feedback?filter=reported_wrong',
    { cookie: ac });
  assert.strictEqual(training.status, 200);
  assert.strictEqual(training.data.checks.length, 1);
  assert.strictEqual(training.data.checks[0].feedback, null,
    'no admin label yet');
  assert.strictEqual(training.data.checks[0].userFeedback.label, 'wrong');
  assert.strictEqual(training.data.checks[0].userFeedback.reportedBy,
    'a@example.com');
  assert.match(training.data.checks[0].userFeedback.note, /seal text/);
  assert.strictEqual(training.data.stats.labeled, 1);
  assert.strictEqual(training.data.stats.wrong, 1);
  assert.strictEqual(training.data.stats.accuracy, 0);
  assert.strictEqual(training.data.stats.userFeedback, 1);
  assert.strictEqual(training.data.stats.userFeedbackWrong, 1);
  assert.strictEqual(training.data.stats.userFeedbackWrongUnreviewed, 1);
  assert.strictEqual(training.data.stats.unlabeled, 1);

  assert.strictEqual((await feedback(bCookie, bCheck.id, 'correct',
    'Real photo, right call.')).status, 200);
  training = await call('GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  assert.strictEqual(training.data.stats.labeled, 2);
  assert.strictEqual(training.data.stats.correct, 1);
  assert.strictEqual(training.data.stats.wrong, 1);
  assert.strictEqual(training.data.stats.accuracy, 0.5);
  assert.strictEqual(training.data.stats.userFeedback, 2);
  assert.strictEqual(training.data.stats.unlabeled, 0);

  // Admin label wins for stats and export, user report is preserved.
  const adminLabeled = await call(
    'POST', '/api/admin/customer-feedback/' + encodeURIComponent(aCheck.id) + '/feedback',
    { cookie: ac, body: { label: 'correct', note: 'Reviewed in ticket.' } });
  assert.strictEqual(adminLabeled.status, 200);
  assert.strictEqual(adminLabeled.data.check.feedback.label, 'correct');
  assert.strictEqual(adminLabeled.data.check.userFeedback.label, 'wrong',
    'admin review does not erase the user report');
  assert.strictEqual(adminLabeled.data.stats.labeled, 2,
    'one check is never counted twice');
  assert.strictEqual(adminLabeled.data.stats.correct, 2);
  assert.strictEqual(adminLabeled.data.stats.wrong, 0);
  assert.strictEqual(adminLabeled.data.stats.accuracy, 1);
  assert.strictEqual(adminLabeled.data.stats.userFeedback, 2);
  assert.strictEqual(adminLabeled.data.stats.userFeedbackWrong, 1);
  assert.strictEqual(adminLabeled.data.stats.userFeedbackWrongUnreviewed, 0,
    'admin review clears the reported-wrong badge count');

  const jsonExport = await call('GET', '/api/admin/customer-feedback/export?format=json',
    { cookie: ac });
  const exportedA = jsonExport.data.checks.find((c) => c.id === aCheck.id) ||
    jsonExport.data.checks.find((c) => c.checkId === aCheck.id);
  assert.strictEqual(exportedA.feedbackLabel, 'correct');
  assert.strictEqual(exportedA.feedbackSource, 'admin');
  assert.strictEqual(exportedA.userFeedbackLabel, 'wrong');
  assert.match(exportedA.userFeedbackNote, /seal text/);
  const exportedB = jsonExport.data.checks.find(
    (c) => c.claimContext === 'user-correct-case damaged tub');
  assert.strictEqual(exportedB.feedbackLabel, 'correct');
  assert.strictEqual(exportedB.feedbackSource, 'user');
  assert.ok(!JSON.stringify(jsonExport.data).includes('a@example.com'),
    'export omits who reported');
  assert.ok(!JSON.stringify(jsonExport.data).includes('b@example.com'));

  const csvExport = await call('GET', '/api/admin/customer-feedback/export?format=csv',
    { cookie: ac });
  assert.ok(csvExport.text.includes('feedback_source'));
  assert.ok(csvExport.text.includes('user_feedback_label'));
  assert.ok(csvExport.text.includes('"admin"'));
  assert.ok(csvExport.text.includes('"user"'));
  assert.ok(!csvExport.text.includes('a@example.com'));

  // User can change, then clear, their own report.
  const changed = await feedback(aCookie, aCheck.id, 'correct',
    'On second look, right call.');
  assert.strictEqual(changed.data.check.feedback.label, 'correct');
  const cleared = await feedback(aCookie, aCheck.id, 'clear', '');
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.data.check.feedback, null);
  training = await call('GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  const aRow = training.data.checks.find((c) => c.id === aCheck.id);
  assert.strictEqual(aRow.userFeedback, null);
  assert.strictEqual(aRow.feedback.label, 'correct',
    'clearing user feedback keeps the admin label');

  // Training uploads are not customer verdicts.
  const upload = await call('POST', '/api/admin/training/upload', {
    cookie: ac,
    body: {
      imageBase64, mimeType: 'image/jpeg', groundTruth: 'real',
      claimContext: 'training upload case',
    },
  });
  assert.strictEqual(upload.status, 201);
  assert.strictEqual(
    (await feedback(ac, upload.data.check.id, 'wrong')).status, 404);
  const trainingAfter = await call('GET', '/api/admin/training?filter=all',
    { cookie: ac });
  assert.strictEqual(trainingAfter.data.stats.totalChecks, 1);
  assert.strictEqual(trainingAfter.data.checks[0].id, upload.data.check.id);
  const customerAfter = await call(
    'GET', '/api/admin/customer-feedback?filter=all', { cookie: ac });
  assert.strictEqual(customerAfter.data.stats.totalChecks, 2);
  assert.ok(customerAfter.data.checks.every((c) => c.source !== 'training'));
  const trainingExport = await call(
    'GET', '/api/admin/training/export?format=json', { cookie: ac });
  assert.strictEqual(trainingExport.data.count, 1);
  assert.strictEqual(trainingExport.data.checks[0].source, 'training');
});
