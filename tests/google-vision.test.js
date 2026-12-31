// Google Cloud Vision Web Detection tests: request shape, metadata
// stripping, match normalization, caching, failure handling, and the
// full server flow with mock OpenAI and mock Google endpoints.
// Run: node --test tests/google-vision.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const sharp = require('sharp');
const {
  checkGoogleWebDetection,
  clearGoogleVisionCache,
  googleVisionConfigured,
  normalizeGoogleWebDetection,
} = require('../lib/google-vision');

const root = path.join(__dirname, '..');

async function patternJpeg(seed = 0, withExif = false) {
  const width = 240;
  const height = 180;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 255 / width + seed) % 256;
      raw[i + 1] = (y * 255 / height) % 256;
      raw[i + 2] = (x + y + seed * 7) % 256;
      if (x > width * 0.55 && y > height * 0.4) raw[i] = 30;
    }
  }
  let image = sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 88 });
  if (withExif) {
    image = sharp(await image.toBuffer()).withExif({
      IFD0: { Make: 'Apple', Model: 'iPhone 16' },
      IFD2: { DateTimeOriginal: '2026:12:30 10:00:00' },
    }).jpeg();
  }
  return image.toBuffer();
}

test('normalizes full, partial, page, and similar matches safely', () => {
  const result = normalizeGoogleWebDetection({
    fullMatchingImages: [
      { url: 'https://cdn.example.com/hoodie.jpg#frag' },
      { url: 'https://cdn.example.com/hoodie.jpg' },
      { url: 'https://nautiluscx.com/own.jpg' },
      { url: 'javascript:alert(1)' },
    ],
    partialMatchingImages: [
      { url: 'https://images.example.net/crop.jpg' },
    ],
    pagesWithMatchingImages: [
      {
        url: 'https://shop.example.com/products/hoodie?ref=1',
        pageTitle: '<b>Torn</b> hoodie &amp; reviews',
        fullMatchingImages: [
          { url: 'https://cdn.example.com/hoodie.jpg' },
        ],
      },
      {
        url: 'https://blog.example.org/review',
        pageTitle: 'Review',
        partialMatchingImages: [
          { url: 'https://images.example.net/crop.jpg' },
        ],
      },
      { url: 'https://forum.example.com/thread', pageTitle: 'Thread' },
    ],
    visuallySimilarImages: [
      { url: 'https://similar.example.com/one.jpg' },
      { url: 'https://similar.example.com/two.jpg' },
    ],
  });
  assert.strictEqual(result.status, 'full_match');
  assert.strictEqual(result.match, 'full');
  assert.strictEqual(result.fullMatchCount, 1);
  assert.strictEqual(result.partialMatchCount, 1);
  assert.strictEqual(result.pageMatchCount, 3);
  assert.strictEqual(result.visuallySimilarCount, 2);
  assert.strictEqual(result.matches[0].domain, 'shop.example.com');
  assert.strictEqual(result.matches[0].title, 'Torn hoodie & reviews');
  assert.ok(!JSON.stringify(result).includes('nautiluscx.com'));
  assert.ok(!JSON.stringify(result).includes('javascript:'));

  const similarOnly = normalizeGoogleWebDetection({
    visuallySimilarImages: [{ url: 'https://similar.example.com/x.jpg' }],
  });
  assert.strictEqual(similarOnly.status, 'no_match');
  assert.strictEqual(similarOnly.match, 'none');
  assert.strictEqual(similarOnly.visuallySimilarCount, 1);
});

test('sends a metadata-stripped copy with the key in a header, then caches', async () => {
  clearGoogleVisionCache();
  const photo = await patternJpeg(3, true);
  const originalMeta = await sharp(photo).metadata();
  assert.ok(originalMeta.exif && originalMeta.exif.length);

  let calls = 0;
  let seen = null;
  const fetchImpl = async (url, options) => {
    calls++;
    seen = { url, options };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        responses: [{
          webDetection: {
            fullMatchingImages: [
              { url: 'https://cdn.example.com/hoodie.jpg' },
            ],
            pagesWithMatchingImages: [{
              url: 'https://shop.example.com/hoodie',
              pageTitle: 'Hoodie',
              fullMatchingImages: [
                { url: 'https://cdn.example.com/hoodie.jpg' },
              ],
            }],
          },
        }],
      }),
      text: async () => '',
    };
  };

  const first = await checkGoogleWebDetection(photo, {
    apiKey: 'test-google-key',
    apiBase: 'https://vision.example.test',
    fetchImpl,
  });
  assert.strictEqual(first.status, 'full_match');
  assert.strictEqual(first.cached, false);
  assert.strictEqual(calls, 1);
  assert.strictEqual(seen.url,
    'https://vision.example.test/v1/images:annotate');
  assert.ok(!seen.url.includes('test-google-key'));
  assert.strictEqual(seen.options.headers['x-goog-api-key'],
    'test-google-key');
  const body = JSON.parse(seen.options.body);
  assert.strictEqual(body.requests[0].features[0].type, 'WEB_DETECTION');
  assert.strictEqual(body.requests[0].features[0].maxResults, 20);
  const sent = Buffer.from(body.requests[0].image.content, 'base64');
  assert.ok(!sent.equals(photo));
  const sentMeta = await sharp(sent).metadata();
  assert.strictEqual(sentMeta.format, 'jpeg');
  assert.ok(!sentMeta.exif || !sentMeta.exif.length,
    'EXIF is stripped before Google');

  const second = await checkGoogleWebDetection(photo, {
    apiKey: 'test-google-key',
    apiBase: 'https://vision.example.test',
    fetchImpl,
  });
  assert.strictEqual(second.status, 'full_match');
  assert.strictEqual(second.cached, true);
  assert.strictEqual(calls, 1, 'recheck does not bill Google twice');
});

test('unconfigured, disabled, malformed, and rate-limited never throw', async () => {
  clearGoogleVisionCache();
  const photo = await patternJpeg(9);
  let calls = 0;
  const countingFetch = async () => {
    calls++;
    throw new Error('should not be called');
  };

  const missing = await checkGoogleWebDetection(photo, {
    env: { NODE_ENV: 'production' },
    fetchImpl: countingFetch,
  });
  assert.strictEqual(missing.status, 'not_configured');
  assert.strictEqual(missing.checked, false);

  const disabled = await checkGoogleWebDetection(photo, {
    apiKey: 'test-google-key',
    enabled: false,
    fetchImpl: countingFetch,
  });
  assert.strictEqual(disabled.status, 'disabled');
  assert.strictEqual(calls, 0);

  assert.strictEqual(googleVisionConfigured({
    NODE_ENV: 'test',
    GOOGLE_CLOUD_VISION_API_KEY: 'test-google-key',
  }), false, 'tests without a mock base never call real Google');
  assert.strictEqual(googleVisionConfigured({
    NODE_ENV: 'test',
    GOOGLE_CLOUD_VISION_API_KEY: 'test-google-key',
    GOOGLE_CLOUD_VISION_API_BASE: 'http://127.0.0.1:1234',
  }), true);
  assert.strictEqual(googleVisionConfigured({
    NODE_ENV: 'production',
    GOOGLE_CLOUD_VISION_API_KEY: 'test-google-key',
    GOOGLE_CLOUD_VISION_ENABLED: '0',
  }), false);

  const malformed = await checkGoogleWebDetection(photo, {
    apiKey: 'test-google-key',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ responses: [{}] }),
      text: async () => '',
    }),
  });
  assert.strictEqual(malformed.status, 'unavailable');
  assert.strictEqual(malformed.reason, 'malformed_response');

  clearGoogleVisionCache();
  let limitedCalls = 0;
  const limitedFetch = async () => {
    limitedCalls++;
    return {
      ok: false,
      status: 429,
      headers: { get: (name) => name === 'retry-after' ? '120' : null },
      json: async () => ({}),
      text: async () => 'slow down',
    };
  };
  const limited = await checkGoogleWebDetection(photo, {
    apiKey: 'test-google-key',
    fetchImpl: limitedFetch,
  });
  assert.strictEqual(limited.reason, 'rate_limited');
  const duringCooldown = await checkGoogleWebDetection(
    await patternJpeg(21), {
      apiKey: 'test-google-key',
      fetchImpl: limitedFetch,
    });
  assert.strictEqual(duringCooldown.reason, 'rate_limited');
  assert.strictEqual(limitedCalls, 1, 'cooldown stops repeat Google calls');
  clearGoogleVisionCache();
});

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => {
    try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); }
  });
});

test('server flow: web full, partial, no match, and similar only', async (t) => {
  const visionResponses = [
    {
      fullMatchingImages: [{ url: 'https://cdn.example.com/hoodie.jpg' }],
      pagesWithMatchingImages: [{
        url: 'https://shop.example.com/hoodie',
        pageTitle: 'Hoodie listing',
        fullMatchingImages: [
          { url: 'https://cdn.example.com/hoodie.jpg' },
        ],
      }],
    },
    {
      partialMatchingImages: [
        { url: 'https://images.example.net/crop.jpg' },
      ],
      pagesWithMatchingImages: [{
        url: 'https://blog.example.org/review',
        pageTitle: 'Review',
        partialMatchingImages: [
          { url: 'https://images.example.net/crop.jpg' },
        ],
      }],
    },
    {},
    {
      visuallySimilarImages: [
        { url: 'https://similar.example.com/hoodie.jpg' },
      ],
    },
  ];
  let visionCalls = 0;
  const mockVision = http.createServer(async (req, res) => {
    const body = await readJson(req);
    visionCalls++;
    assert.strictEqual(req.url, '/v1/images:annotate');
    assert.strictEqual(req.headers['x-goog-api-key'], 'test-google-key');
    assert.strictEqual(body.requests[0].features[0].type, 'WEB_DETECTION');
    const webDetection = visionResponses.shift() || {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ responses: [{ webDetection }] }));
  });
  const visionPort = await listen(mockVision);

  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({
        results: [{ outcome: 'not_detected' }],
      }));
    }
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    const verdict = {
      verdict: 'likely_real', riskScore: 10, summary: 'Looks real.',
      textFindings: [], claimRegion: '', evidenceSignals: ['Clean photo.'],
      areasToZoom: [], recommendedNextStep: 'Refund as normal.',
      customerReply: 'Thanks for the photo.',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-vision-'));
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
      GOOGLE_CLOUD_VISION_API_KEY: 'test-google-key',
      GOOGLE_CLOUD_VISION_API_BASE: 'http://127.0.0.1:' + visionPort,
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      ADMIN_EMAILS: 'admin@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockVision.close(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  let health = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) { health = await res.json(); break; }
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(health, 'server booted');
  assert.strictEqual(health.webMatchConfigured, true);

  const call = async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  const signup = await call('POST', '/api/auth/signup', {
    body: {
      email: 'vision@example.com', password: 'password123',
      name: 'Test', company: 'Store',
    },
  });
  assert.strictEqual(signup.status, 201);
  const analyze = async (seed, claimContext) => {
    const photo = await patternJpeg(seed);
    const result = await call('POST', '/api/analyze', {
      cookie: signup.cookie,
      body: {
        imageBase64: photo.toString('base64'),
        mimeType: 'image/jpeg',
        claimContext,
      },
    });
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    return result.data.result;
  };

  const full = await analyze(31, 'Hoodie arrived with a torn seam');
  assert.strictEqual(full.verdict, 'likely_real',
    'web match does not relabel the AI verdict');
  assert.strictEqual(full.photoSource.status, 'web_match');
  assert.strictEqual(full.photoSource.label, 'Photo found online');
  assert.strictEqual(full.photoSource.web.status, 'full_match');
  assert.strictEqual(full.photoSource.web.matches[0].domain,
    'shop.example.com');
  assert.ok(full.riskScore >= 88);
  assert.match(full.evidenceSignals.join(' '),
    /Google found a full match/i);
  assert.match(full.recommendedNextStep, /fresh photo/i);
  assert.ok(!JSON.stringify(full).includes('test-google-key'));

  const partial = await analyze(47, 'Jacket zipper broke on arrival');
  assert.strictEqual(partial.photoSource.status, 'web_partial_match');
  assert.ok(partial.riskScore >= 68);

  const noMatch = await analyze(63, 'Shoes arrived scuffed');
  assert.strictEqual(noMatch.photoSource.web.status, 'no_match');
  assert.strictEqual(noMatch.riskScore, 10);
  assert.match(noMatch.photoSource.summary,
    /found no full or partial match/i);
  assert.match(noMatch.photoSource.summary,
    /does not prove the photo is original/i);

  const similar = await analyze(79, 'Bag strap tore on arrival');
  assert.strictEqual(similar.photoSource.web.status, 'no_match');
  assert.strictEqual(similar.photoSource.web.visuallySimilarCount, 1);
  assert.strictEqual(similar.riskScore, 10,
    'visually similar alone never raises risk');
  assert.strictEqual(visionCalls, 4);

  const dash = await call('GET', '/api/dashboard',
    { cookie: signup.cookie });
  assert.strictEqual(dash.status, 200);
  const historyFull = dash.data.checks.find((c) =>
    c.photoSource && c.photoSource.status === 'web_match');
  assert.ok(historyFull, 'history carries the web-match status');
  assert.strictEqual(historyFull.photoSource.webMatch, 'full');
  assert.strictEqual(historyFull.photoSource.webMatches[0].domain,
    'shop.example.com');
});

test('env, admin, privacy, and plan copy name the web check', () => {
  const render = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
  assert.match(render, /GOOGLE_CLOUD_VISION_API_KEY/);
  assert.match(render, /sync: false/);
  const admin = fs.readFileSync(
    path.join(root, 'public/admin.html'), 'utf8');
  assert.match(admin, /hero-webmatch/);
  assert.match(admin, /Web match/);
  const privacy = fs.readFileSync(
    path.join(root, 'public/privacy.html'), 'utf8');
  assert.match(privacy, /Google Cloud Vision/);
  assert.match(privacy, /metadata stripped/);
  const plans = fs.readFileSync(path.join(root, 'public/plans.html'), 'utf8');
  assert.match(plans, /Web photo match/);
  for (const file of ['lib/google-vision.js', 'server.js',
    'public/dashboard.html', 'public/index.html', 'public/admin.html',
    'public/plans.html', 'public/privacy.html']) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(!text.includes('—'), file + ' contains an em dash');
  }
});
