// Local photo-source tests: internal reuse fingerprints, EXIF, and
// screenshot signals. Google web matching is covered separately with
// mocks in tests/google-vision.test.js.
// Run: node --test tests/photo-source.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const sharp = require('sharp');
const { analyzePhotoSource, compareFingerprints } =
  require('../lib/photo-source');

const root = path.join(__dirname, '..');

async function patternJpeg(width = 240, height = 180, seed = 0) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 255 / width + seed) % 256;
      raw[i + 1] = (y * 255 / height) % 256;
      raw[i + 2] = ((x + y + seed * 7) % 256);
      if (x > width * 0.55 && y > height * 0.4) raw[i] = 30;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 88 }).toBuffer();
}

test('fingerprints match exact and resized copies, not different photos', async () => {
  const original = await patternJpeg();
  const resized = await sharp(original).resize(120, 90)
    .jpeg({ quality: 68 }).toBuffer();
  const different = await patternJpeg(240, 180, 140);
  const a = await analyzePhotoSource(original);
  const same = await analyzePhotoSource(original);
  const small = await analyzePhotoSource(resized);
  const other = await analyzePhotoSource(different);
  assert.strictEqual(compareFingerprints(a.fingerprint, same.fingerprint).match,
    'exact');
  assert.strictEqual(compareFingerprints(a.fingerprint, small.fingerprint).match,
    'near');
  assert.strictEqual(compareFingerprints(a.fingerprint, other.fingerprint).match,
    'none');
  // The public source object never carries the fingerprint itself once
  // the server strips it; the analyzer keeps it in its own field.
  assert.ok(a.fingerprint.exactHash);
  assert.strictEqual(a.metadata.hasCameraMetadata, false);
  assert.ok(a.signals.some((s) => s.code === 'no_camera_metadata'));
});

test('blankish frames need tighter agreement to match', () => {
  const base = {
    exactHash: 'a'.repeat(64),
    dHash: '0'.repeat(16),
    thumbnailHash: 'f'.repeat(64),
    colorHash: 'f'.repeat(48),
    width: 1000,
    height: 1000,
  };
  const loose = {
    ...base,
    exactHash: 'b'.repeat(64),
    dHash: '000000000000003f',
    thumbnailHash: 'f'.repeat(56) + '0'.repeat(8),
    colorHash: 'e'.repeat(48),
  };
  assert.strictEqual(compareFingerprints(base, loose).match, 'possible');
});

test('EXIF camera, old date, future date, and editing software signals', async () => {
  const base = await patternJpeg();
  const now = new Date('2026-12-30T12:00:00Z');
  const withExif = (exif) => sharp(base).withExif(exif).jpeg().toBuffer();

  const recent = await analyzePhotoSource(await withExif({
    IFD0: { Make: 'Apple', Model: 'iPhone 16', Software: '18.1' },
    IFD2: { DateTimeOriginal: '2026:12:29 10:00:00' },
  }), { now });
  assert.strictEqual(recent.status, 'camera_metadata');
  assert.strictEqual(recent.metadata.cameraMake, 'Apple');
  assert.strictEqual(recent.metadata.capturedAt, '2026-12-29T10:00:00.000Z');
  assert.ok(!recent.signals.some((s) => s.code === 'old_capture_date'));

  const old = await analyzePhotoSource(await withExif({
    IFD0: { Make: 'Samsung', Model: 'Galaxy S23' },
    IFD2: { DateTimeOriginal: '2023:01:02 03:04:05' },
  }), { now });
  assert.ok(old.signals.some((s) => s.code === 'old_capture_date' &&
    s.severity === 'medium'));

  const future = await analyzePhotoSource(await withExif({
    IFD0: { Make: 'Apple', Model: 'iPhone 16' },
    IFD2: { DateTimeOriginal: '2027:06:01 10:00:00' },
  }), { now });
  assert.ok(future.signals.some((s) => s.code === 'future_capture_date'));

  const edited = await analyzePhotoSource(await withExif({
    IFD0: { Software: 'Adobe Photoshop 26.0' },
  }), { now });
  assert.strictEqual(edited.metadata.editingSoftware, 'Adobe Photoshop 26.0');
  assert.ok(edited.signals.some((s) => s.code === 'editing_software'));
  // GPS and serial data are never surfaced.
  assert.ok(!JSON.stringify(edited).match(/gps|serial/i));
});

test('screenshot tells stay conservative', async () => {
  const screenPng = await sharp({
    create: { width: 1170, height: 2532, channels: 3,
      background: { r: 24, g: 32, b: 40 } },
  }).png().toBuffer();
  const shot = await analyzePhotoSource(screenPng);
  assert.strictEqual(shot.status, 'screenshot_likely');
  assert.strictEqual(shot.screenshot.likely, true);

  const named = await analyzePhotoSource(await patternJpeg(),
    { filename: 'Screenshot 2026-12-30 at 9.41.00 PM.png' });
  assert.strictEqual(named.screenshot.likely, true);
  assert.strictEqual(named.screenshot.confidence, 'high');

  // A JPEG at a screen size with no camera data is only a possible:
  // resized camera photos land on those sizes too.
  const screenJpeg = await sharp({
    create: { width: 1920, height: 1080, channels: 3,
      background: { r: 90, g: 90, b: 90 } },
  }).jpeg().toBuffer();
  const possible = await analyzePhotoSource(screenJpeg);
  assert.strictEqual(possible.screenshot.likely, false);
  assert.strictEqual(possible.screenshot.confidence, 'possible');

  // Camera EXIF at a screen size is not called a screenshot.
  const camera = await analyzePhotoSource(await sharp(screenJpeg)
    .withExif({ IFD0: { Make: 'Canon', Model: 'EOS R5' } })
    .jpeg().toBuffer());
  assert.strictEqual(camera.screenshot.likely, false);
  assert.strictEqual(camera.status, 'camera_metadata');
});

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('reuse across accounts, recheck handling, demo never indexed', async (t) => {
  const photo = await patternJpeg();
  const resized = await sharp(photo).resize(120, 90)
    .jpeg({ quality: 68 }).toBuffer();
  const screenshot = await sharp({
    create: { width: 1170, height: 2532, channels: 3,
      background: { r: 24, g: 32, b: 40 } },
  }).png().toBuffer();

  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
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

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-source-'));
  const appPort = 24000 + Math.floor(Math.random() * 2000);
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
      GOOGLE_CLOUD_VISION_API_KEY: '',
      GOOGLE_CLOUD_VISION_API_BASE: '',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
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
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Test', company: 'Store' },
    });
    assert.strictEqual(r.status, 201, email);
    return r.cookie;
  };
  const analyze = (cookie, image, claimContext, extra = {}) =>
    call('POST', '/api/analyze', {
      cookie,
      body: {
        imageBase64: image.toString('base64'),
        mimeType: extra.mimeType || 'image/jpeg',
        claimContext,
        ...extra,
      },
    });

  // Demo first: EXIF/screenshot signals only, never indexed, so it
  // cannot poison the first real account check below.
  await call('POST', '/api/unlock', { body: { email: 'demo@example.com' } });
  const demo = await call('POST', '/api/analyze', {
    body: {
      email: 'demo@example.com',
      imageBase64: photo.toString('base64'),
      mimeType: 'image/jpeg',
      claimContext: 'Hoodie arrived with a torn seam',
    },
  });
  assert.strictEqual(demo.status, 200);
  assert.strictEqual(demo.data.result.photoSource.reuse.checked, false);
  assert.strictEqual(demo.data.result.photoSource.reuse.match, 'none');

  const cookieA = await signup('a@example.com');
  const first = await analyze(cookieA, photo,
    'Hoodie arrived with a torn seam');
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.data.result.verdict, 'likely_real');
  assert.strictEqual(first.data.result.riskScore, 10);
  assert.strictEqual(first.data.result.photoSource.reuse.checked, true);
  assert.strictEqual(first.data.result.photoSource.reuse.match, 'none');
  assert.ok(!JSON.stringify(first.data).includes('exactHash'),
    'fingerprint never reaches the response');

  // Same account, same claim, right away: a recheck, not reuse risk.
  const recheck = await analyze(cookieA, photo,
    'Hoodie arrived with a torn seam');
  assert.strictEqual(recheck.data.result.photoSource.reuse.scope,
    'same_account_recheck');
  assert.strictEqual(recheck.data.result.riskScore, 10);

  // Same account, different claim: seen before, risk raised, verdict
  // label stays about AI, not source.
  const reused = await analyze(cookieA, photo,
    'Jacket zipper broke on arrival');
  assert.strictEqual(reused.data.result.verdict, 'likely_real');
  assert.strictEqual(reused.data.result.photoSource.status, 'seen_before');
  assert.strictEqual(reused.data.result.photoSource.reuse.scope,
    'same_account');
  assert.ok(reused.data.result.photoSource.reuse.firstSeenAt);
  assert.ok(reused.data.result.riskScore >= 80);
  assert.match(reused.data.result.evidenceSignals.join(' '),
    /exact photo was already checked in your account/i);
  assert.match(reused.data.result.recommendedNextStep, /fresh photo/i);

  // Different account, resized copy: near match, anonymous.
  const cookieB = await signup('b@example.com');
  const cross = await analyze(cookieB, resized,
    'Hoodie arrived with a torn seam');
  assert.strictEqual(cross.data.result.photoSource.status, 'seen_before');
  assert.strictEqual(cross.data.result.photoSource.reuse.match, 'near');
  assert.strictEqual(cross.data.result.photoSource.reuse.scope,
    'other_account');
  assert.strictEqual(cross.data.result.photoSource.reuse.firstSeenAt, null);
  assert.strictEqual(cross.data.result.photoSource.reuse.previousCheckId, null);
  assert.ok(cross.data.result.riskScore >= 82);
  assert.ok(!JSON.stringify(cross.data).includes('a@example.com'));

  // Screenshot in the dashboard: source risk without an AI relabel.
  const shot = await analyze(cookieB, screenshot,
    'Hoodie arrived with a torn seam', { mimeType: 'image/png' });
  assert.strictEqual(shot.data.result.verdict, 'likely_real');
  assert.strictEqual(shot.data.result.photoSource.status, 'screenshot_likely');
  assert.ok(shot.data.result.riskScore >= 45);

  // History carries the sanitized source status.
  const dash = await call('GET', '/api/dashboard', { cookie: cookieA });
  assert.strictEqual(dash.status, 200);
  assert.ok(dash.data.checks.some((c) =>
    c.photoSource && c.photoSource.status === 'seen_before'));

  // The store holds fingerprints, never photo bytes.
  const stored = fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');
  const parsed = JSON.parse(stored);
  assert.ok(parsed.photoFingerprints.length >= 4);
  assert.ok(!stored.includes(photo.toString('base64').slice(0, 80)));
  const demoCheck = parsed.checks.find((c) => c.source === 'demo');
  assert.ok(!parsed.photoFingerprints.some((f) =>
    String(f.check_id) === String(demoCheck.id)));
});

test('duplicate detection is built copy, privacy discloses fingerprints', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const at = html.indexOf('Duplicate and web photo detection');
  assert.ok(at > -1);
  assert.ok(!html.slice(at, at + 120).includes('Coming soon'));
  assert.match(html, /photo fingerprint \(hashes, not the photo\)/);
  const privacy = fs.readFileSync(
    path.join(root, 'public/privacy.html'), 'utf8');
  assert.match(privacy, /photo fingerprint/);
  assert.match(privacy, /do not identify the other account/);
  assert.match(privacy, /Google Cloud Vision/);
  assert.match(privacy, /metadata stripped/);
  for (const file of ['public/index.html', 'public/dashboard.html',
    'public/admin.html', 'public/privacy.html', 'server.js',
    'lib/photo-source.js', 'lib/google-vision.js', 'lib/store.js']) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(!text.includes('—'), file + ' contains an em dash');
  }
});
