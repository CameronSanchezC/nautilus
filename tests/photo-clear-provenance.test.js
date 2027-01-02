// Dec 31, 2026: scanned photos move into the result and clear from
// the upload area on mobile too (dashboard, admin scan + training,
// landing demo), deploy smoke expects the signed-out /admin
// redirect, and AI stamp checks are split: local reader on by
// default, OpenAI provenance backup paused separately.
// Run: node --test tests/photo-clear-provenance.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const smoke = require('../scripts/deploy-smoke.js');

test('dashboard: photo in result, upload cleared, remove/next, mobile scroll', () => {
  const html = read('public/dashboard.html');
  assert.ok(html.includes('moveCheckedPhotoToResult();'));
  assert.ok(html.includes('clearCheckedPhoto();'));
  assert.ok(html.includes('remove.textContent = "Remove photo"'));
  assert.ok(html.includes('next.textContent = "Scan another"'));
  assert.ok(html.includes('next.addEventListener("click", function(){ fileInput.click(); })'));
  assert.ok(html.includes('window.matchMedia("(max-width: 900px)")'),
    'mobile scrolls to the result instead of leaving a cleared upload');
  assert.ok(html.includes('.result-photo-actions{width:100%}'));
  assert.ok(!html.includes('Verifying origin'),
    'scan steps do not claim an origin/stamp pass while paused');
  assert.ok(html.includes('"Checking consistency"'));
});

test('admin scan and training: one photo copy, upload cleared, remove/next', () => {
  const html = read('public/admin.html');
  for (const line of [
    'bindAdminPhotoPicker("admin")',
    'bindAdminPhotoPicker("training")',
    'adminResultPhotoHtml("admin")',
    'adminResultPhotoHtml("training")',
    'finishAdminPhoto("admin")',
    'finishAdminPhoto("training")',
    'state.resultUrl = state.previewUrl;',
    'state.previewUrl = "";',
    'function clearAdminUploadPhoto(kind)',
    '$(ids.file).value = "";',
    'img.removeAttribute("src");',
    '$(ids.hint).textContent = "Original file, up to 8 MB.";',
    '$(ids.run).disabled = true;',
    'data-photo-remove=',
    'data-photo-next=',
    'removeAdminResultPhoto(kind);',
    'URL.revokeObjectURL(state.resultUrl)',
    'window.matchMedia("(max-width: 900px)")',
    'id="admin-check-run" disabled',
    'id="training-upload-run" disabled',
  ]) assert.ok(html.includes(line), line);
  assert.ok(!html.includes('adminCheckPreviewUrl'),
    'no duplicate admin preview/result photo state');
  assert.ok(!html.includes('trainingPreviewUrl'),
    'no duplicate training preview/result photo state');
  // Errors keep the chosen photo for a retry.
  assert.ok(html.includes('button.disabled = !fileInput.files.length;'));
});

test('landing demo: photo moves to result, upload clears, remove/next', () => {
  const html = read('public/index.html');
  for (const line of [
    'function clearUploadPhoto()',
    'function movePhotoToResult()',
    'function removeResultPhoto()',
    'figure.appendChild(preview)',
    'var card = $("verdict-box").querySelector(".report-card");',
    '(card || $("verdict-box")).prepend(figure);',
    'movePhotoToResult();',
    'clearUploadPhoto();',
    'remove.textContent = "Remove photo"',
    'next.textContent = "Scan another"',
    'if (!demoLimitHit)',
    'var selection = ++photoSelection;',
    'if (selection !== photoSelection) return;',
    'if (selection === photoSelection)',
    'window.matchMedia("(max-width: 900px)")',
    '"Checking consistency"',
  ]) assert.ok(html.includes(line), line);
  assert.ok(!html.includes('Verifying origin'));
  const success = html.slice(html.indexOf('completeScan(box, function(){'));
  assert.ok(success.indexOf('renderVerdict') <
    success.indexOf('movePhotoToResult();'));
  assert.ok(success.indexOf('movePhotoToResult();') <
    success.indexOf('clearUploadPhoto();'),
    'verdict renders, photo moves, then upload clears');
});

test('smoke expects signed-out /admin redirect to /dashboard', () => {
  const routes = smoke.liveRoutes('https://nautiluscx.com',
    'https://app.nautiluscx.com');
  const admin = routes.find((r) => r[2] === '/admin');
  assert.ok(admin, 'admin route present');
  assert.strictEqual(admin[3], 302);
  assert.strictEqual(admin[5], '/dashboard');
  const src = read('scripts/deploy-smoke.js');
  assert.ok(src.includes("headers.get('location')"));
  assert.ok(src.includes('expectedLocation'));
});

test('stamp split: local on by default, OpenAI backup opt-in only', () => {
  const server = read('server.js');
  assert.ok(server.includes(
    "!['0', 'false', 'off', 'no'].includes(envFlag('PROVENANCE_LOCAL_ENABLED'))"),
    'local reader defaults on');
  assert.ok(server.includes(
    "['1', 'true', 'on', 'yes'].includes(envFlag('OPENAI_PROVENANCE_ENABLED'))"),
    'OpenAI backup defaults paused');
  assert.ok(server.includes('if (localProvenanceEnabled()) {'));
  assert.ok(server.includes('const finalProvenance = async (verdictSoFar) => {'),
    'Synth backup runs last');
  assert.ok(server.includes('if (isFlaggedVerdict(verdictSoFar)) {'),
    'Synth skipped when AI already found');
  assert.ok(server.includes("openaiSkipped: 'ai_already_found'"));
  assert.ok(server.includes("method: 'disabled'"));
  assert.ok(server.includes('stripStampClaims(result);'));
  assert.ok(server.includes('...provenanceFlags(),'),
    'health reports the flags');
  assert.ok(server.includes('provenanceLocalEnabled: localProvenanceEnabled(),'));
  assert.ok(server.includes('openaiProvenanceEnabled: openAiProvenanceEnabled(),'));
  const yaml = read('render.yaml');
  assert.ok(yaml.includes(
    '- key: PROVENANCE_LOCAL_ENABLED\n        value: "1"'));
  assert.ok(yaml.includes(
    '- key: OPENAI_PROVENANCE_ENABLED\n        value: "1"'));
  assert.ok(!yaml.includes('- key: PROVENANCE_ENABLED\n'),
    'retired single switch gone from render.yaml');
  const readme = read('README.md');
  assert.ok(readme.includes('PROVENANCE_LOCAL_ENABLED=1'));
  assert.ok(readme.includes('OPENAI_PROVENANCE_ENABLED=1'));
});

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('both paused: no provenance call, no stamp claims, model verdict stands', async (t) => {
  let provenanceCalls = 0;
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      provenanceCalls += 1;
      return res.end(JSON.stringify({ results: [{ outcome: 'detected' }] }));
    }
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    const verdict = {
      verdict: 'likely_ai_edited', riskScore: 82,
      summary: 'Likely AI-edited. AI stamp found in this file: content credentials say so.',
      textFindings: [], claimRegion: '',
      evidenceSignals: [
        'AI stamp found in this file: OpenAI content credentials.',
        'The tear edges look painted on.',
      ],
      areasToZoom: ['Check the SynthID watermark area'],
      recommendedNextStep: 'Ask for another photo.',
      customerReply: 'Thanks for sending this over. Could you share one more photo?',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-prov-'));
  const appPort = 26000 + Math.floor(Math.random() * 2000);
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
      PROVENANCE_LOCAL_ENABLED: '0',
      OPENAI_PROVENANCE_ENABLED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  let health = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      health = await res.json();
      if (res.ok) break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.strictEqual(health.provenanceEnabled, false);
  assert.strictEqual(health.provenanceLocalEnabled, false);
  assert.strictEqual(health.openaiProvenanceEnabled, false);

  const jpeg = fs.readFileSync(
    path.join(root, 'hero-options', 'A-dark-courier.jpg'));
  assert.strictEqual((await fetch(base + '/api/unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'a@example.com' }),
  })).status, 200);
  const res = await fetch(base + '/api/analyze', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'a@example.com',
      imageBase64: jpeg.toString('base64'),
      mimeType: 'image/jpeg',
    }),
  });
  assert.strictEqual(res.status, 200);
  const result = (await res.json()).result;
  assert.strictEqual(provenanceCalls, 0, 'OpenAI provenance never called');
  assert.deepStrictEqual(result.provenance, {
    checked: false, detected: false, method: 'disabled',
    markerPresent: false, signals: [],
  });
  assert.strictEqual(result.verdict, 'likely_ai_edited',
    'vision verdict stands on its own');
  assert.strictEqual(result.riskScore, 82,
    'no stamp override raises the score');
  const allText = JSON.stringify(result);
  assert.ok(!/ai stamp|provenance|content credentials|c2pa|synthid/i
    .test(allText.replace('"provenance"', '').replace('"c2paPresent"', '')),
  'no stamp claims anywhere in the result: ' + allText);
  assert.ok(result.evidenceSignals.includes(
    'The tear edges look painted on.'), 'visual evidence kept');
});

test('local on, OpenAI paused: local stamp read, zero backup calls', async (t) => {
  let provenanceCalls = 0;
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      provenanceCalls += 1;
      return res.end(JSON.stringify({ results: [{ outcome: 'detected' }] }));
    }
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    const verdict = {
      verdict: 'likely_real', riskScore: 12,
      summary: 'Looks like a real claim photo.',
      textFindings: [], claimRegion: '',
      evidenceSignals: ['Lighting and shadows line up.'],
      areasToZoom: [],
      recommendedNextStep: 'Proceed with the claim.',
      customerReply: 'Thanks for sending this over.',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-prov-local-'));
  const appPort = 28000 + Math.floor(Math.random() * 2000);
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
      // Empty = unset defaults: local reader on, OpenAI backup paused.
      PROVENANCE_LOCAL_ENABLED: '',
      OPENAI_PROVENANCE_ENABLED: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  let health = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      health = await res.json();
      if (res.ok) break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.strictEqual(health.provenanceEnabled, true);
  assert.strictEqual(health.provenanceLocalEnabled, true,
    'local reader on by default');
  assert.strictEqual(health.openaiProvenanceEnabled, false,
    'OpenAI backup paused by default');

  const jpeg = fs.readFileSync(
    path.join(root, 'hero-options', 'A-dark-courier.jpg'));
  assert.strictEqual((await fetch(base + '/api/unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'b@example.com' }),
  })).status, 200);
  const res = await fetch(base + '/api/analyze', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'b@example.com',
      imageBase64: jpeg.toString('base64'),
      mimeType: 'image/jpeg',
    }),
  });
  assert.strictEqual(res.status, 200);
  const result = (await res.json()).result;
  assert.strictEqual(provenanceCalls, 0,
    'OpenAI provenance backup never called while paused');
  assert.strictEqual(result.provenance.checked, true,
    'local reader checked the file');
  assert.strictEqual(result.provenance.method, 'ai_marker_check');
  assert.strictEqual(result.provenance.detected, false);
  assert.strictEqual(result.verdict, 'likely_real');
});
