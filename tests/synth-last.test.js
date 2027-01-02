// Synth-last sequence (Jan 1, 2027): local stamp -> Luna passes
// (full frame, text audit, damage zoom) -> OpenAI SynthID backup
// ONLY when no AI was found (likely_real / uncertain). When Luna
// or the zoomer already flags AI, the rate-limited backup is
// skipped; when Luna says real, the backup fires last and a
// detected stamp upgrades the verdict.
// Run: node --test tests/synth-last.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('Synth fires only when local + Luna found no AI', async (t) => {
  let provenanceCalls = 0;
  let provenanceDetected = true;
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      provenanceCalls += 1;
      return res.end(JSON.stringify({
        results: [{ outcome: provenanceDetected ? 'detected' : 'not_detected',
          type: 'synthid', model: 'ChatGPT / gpt-image' }],
      }));
    }
    const text = JSON.stringify(body);
    if (text.includes('damage-zoom pass')) {
      const strong = text.includes('zoom ai case');
      const tiles = Array.from({ length: 9 }, (_, i) => ({
        tile: i + 1, score: strong && i < 2 ? 85 : 5,
        evidence: strong && i < 2 ? 'threads float over the seam' : 'clean',
      }));
      return res.end(JSON.stringify({ choices: [{ message: { content:
        JSON.stringify({ tiles, overallScore: strong ? 80 : 5, summary: 'zoom' }) } }] }));
    }
    if (text.includes('text-audit pass')) {
      return res.end(JSON.stringify({ choices: [{ message: { content:
        JSON.stringify({ findings: [] }) } }] }));
    }
    const verdict = text.includes('luna ai case') ? 'likely_ai_edited'
      : text.includes('uncertain case') ? 'uncertain' : 'likely_real';
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      verdict, riskScore: verdict === 'likely_real' ? 8 : 80,
      summary: 'Mock verdict.', textFindings: [], claimRegion: '',
      evidenceSignals: ['Mock evidence.'], areasToZoom: [],
      recommendedNextStep: 'Proceed.', customerReply: 'Thanks for the photo.',
    }) } }] }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-synth-'));
  const appPort = 25000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(appPort),
      DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      OPENAI_PROVENANCE_ENABLED: '1',
      DEMO_DAILY_LIMIT: '50', DEMO_GLOBAL_DAILY_LIMIT: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const real = fs.readFileSync(
    path.join(__dirname, '..', 'hero-options', 'A-dark-courier.jpg'));
  let n = 0;
  const scan = async (claim) => {
    // Distinct bytes per scan so the 24h provenance cache cannot
    // mask whether the backup actually fired.
    const img = Buffer.concat([real, Buffer.from('variant-' + (n++))]);
    const res = await fetch(base + '/api/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', claimContext: claim,
        imageBase64: img.toString('base64'), mimeType: 'image/jpeg' }),
    });
    assert.strictEqual(res.status, 200);
    return (await res.json()).result;
  };
  await fetch(base + '/api/unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'a@example.com' }),
  });

  // Luna already found AI: Synth skipped, budget saved.
  let result = await scan('luna ai case');
  assert.strictEqual(result.verdict, 'likely_ai_edited');
  assert.strictEqual(provenanceCalls, 0, 'Synth skipped when Luna flags AI');
  assert.strictEqual(result.provenance.openaiSkipped, undefined,
      'customer result hides the vendor-named skip field');

  // Zoomer found AI though full frame said real: Synth skipped.
  result = await scan('zoom ai case');
  assert.strictEqual(result.verdict, 'likely_ai_edited');
  assert.strictEqual(provenanceCalls, 0, 'Synth skipped when zoom flags AI');
  assert.strictEqual(result.provenance.openaiSkipped, undefined,
      'customer result hides the vendor-named skip field');

  // Luna says real: Synth fires last and upgrades on a stamp.
  result = await scan('clean case');
  assert.strictEqual(provenanceCalls, 1, 'Synth fires when Luna says real');
  assert.strictEqual(result.verdict, 'likely_ai_edited');
  assert.ok(result.riskScore >= 90);
  assert.strictEqual(result.provenance.method, 'verified_ai_marker');
  assert.strictEqual(result.evidenceSignals[0],
    'Verified AI edit marker found in this photo.');
  assert.ok(!/synthid|openai|chatgpt|gpt-image|c2pa/i
    .test(JSON.stringify(result)), 'demo hides marker source');
  assert.strictEqual(result.provenance.detected, true);

  // Uncertain: Synth fires too.
  result = await scan('uncertain case');
  assert.strictEqual(provenanceCalls, 2, 'Synth fires when uncertain');
  assert.strictEqual(result.verdict, 'likely_ai_edited');

  // Real + no stamp: verdict stands, nothing lowered.
  provenanceDetected = false;
  result = await scan('clean case');
  assert.strictEqual(provenanceCalls, 3);
  assert.strictEqual(result.verdict, 'likely_real');
  assert.strictEqual(result.provenance.detected, false);
});
