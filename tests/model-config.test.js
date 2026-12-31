// Checker model config tests. Run: node --test tests/model-config.test.js
// Mock OpenAI only. No live calls, no credit spent.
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

test('default checker model is gpt-6-luna with compatible params', async (t) => {
  const chatBodies = [];
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    chatBodies.push(body);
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

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-model-'));
  const appPort = 23000 + Math.floor(Math.random() * 2000);
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(appPort),
    DATA_DIR: dataDir,
    DATABASE_URL: '',
    INTEGRATION_SECRET_KEY: 'test-integration-secret',
    OPENAI_API_KEY: 'test-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
  };
  // The code default must be what runs when Render has no override.
  delete env.OPENAI_MODEL;
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (app.exitCode === null) app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const post = (apiPath, body) => fetch(base + apiPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.strictEqual(
    (await post('/api/unlock', { email: 'a@example.com' })).status, 200);
  const jpeg = fs.readFileSync(
    path.join(__dirname, '..', 'hero-options', 'A-dark-courier.jpg'));
  const check = await post('/api/analyze', {
    email: 'a@example.com',
    imageBase64: jpeg.toString('base64'),
    mimeType: 'image/jpeg',
  });
  assert.strictEqual(check.status, 200);

  // Pass 1 (full image) + pass 2 (quadrant text audit).
  assert.strictEqual(chatBodies.length, 2);
  for (const body of chatBodies) {
    assert.strictEqual(body.model, 'gpt-6-luna');
    assert.strictEqual(body.reasoning_effort, 'low');
    // Reasoning models reject custom temperature at low effort.
    assert.ok(!('temperature' in body), 'no temperature sent to Luna');
    assert.deepStrictEqual(body.response_format, { type: 'json_object' });
    const images = body.messages[1].content
      .filter((part) => part.type === 'image_url');
    assert.ok(images.length >= 1, 'image input present');
    for (const image of images) {
      assert.strictEqual(image.image_url.detail, 'high');
    }
  }
  // Caps leave room for reasoning tokens plus the JSON verdict.
  const caps = chatBodies.map((b) => b.max_completion_tokens).sort((a, b) => a - b);
  assert.deepStrictEqual(caps, [1600, 2400]);

  // render.yaml and README agree with the code default, so a blueprint
  // sync cannot silently put the checker back on the old model.
  const root = path.join(__dirname, '..');
  assert.match(fs.readFileSync(path.join(root, 'render.yaml'), 'utf8'),
    /key: OPENAI_MODEL\s*\n\s*value: gpt-6-luna/);
  assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'),
    /OPENAI_MODEL`: defaults to `gpt-6-luna`/);
});
