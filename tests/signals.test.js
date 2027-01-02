const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const {
  perceptualHash, hammingDistanceHex, findDuplicate,
  metadataDiagnostics, collectSignals, ensureCaptureRoute,
  applyDuplicateSignal,
} = require('../lib/signals');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

async function gradientJpeg(width, height, quality) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = Math.round((x / width) * 255);
      raw[i + 1] = Math.round((y / height) * 255);
      raw[i + 2] = x > width / 2 ? 200 : 40;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality }).toBuffer();
}

test('perceptual hash survives resize and re-encode', async () => {
  const a = await gradientJpeg(320, 240, 90);
  const b = await sharp(a).resize(160, 120).jpeg({ quality: 60 }).toBuffer();
  const ha = await perceptualHash(a);
  const hb = await perceptualHash(b);
  assert.match(ha, /^[0-9a-f]{16}$/);
  assert.ok(hammingDistanceHex(ha, hb) <= 6,
    'distance ' + hammingDistanceHex(ha, hb));
  assert.equal(findDuplicate(ha, [
    { checkId: 7, createdAt: '2027-01-01', source: 'dashboard',
      perceptualHash: hb },
  ]).checkId, 7);
  assert.equal(findDuplicate(ha, [
    { checkId: 8, perceptualHash: 'ffffffffffffffff' },
  ]), null);
  assert.equal(hammingDistanceHex('nope', ha), null);
});

test('collectSignals keeps hashes and presence-only metadata', async () => {
  const img = await gradientJpeg(200, 150, 85);
  const signals = await collectSignals(img, 'image/jpeg');
  assert.match(signals.exactHash, /^[0-9a-f]{64}$/);
  assert.match(signals.perceptualHash, /^[0-9a-f]{16}$/);
  assert.equal(signals.metadata.format, 'jpeg');
  assert.equal(signals.metadata.width, 200);
  assert.equal(signals.metadata.hasExif, false);
  // No metadata values, no photo bytes anywhere in the signal blob.
  const blob = JSON.stringify(signals);
  assert.ok(!/gps|serial|latitude|longitude/i.test(blob));
  assert.ok(!blob.includes(img.toString('base64').slice(0, 40)));
  const meta = await metadataDiagnostics(Buffer.from('not an image'),
    'image/jpeg');
  assert.equal(meta.format, null);
});

test('duplicate match routes real to uncertain human review, never AI', () => {
  const result = {
    verdict: 'likely_real', riskScore: 8, overallScore: 8,
    summary: 'Likely real.', evidenceSignals: [],
    diagnostics: { signals: { perceptualHash: 'aaaaaaaaaaaaaaaa',
      duplicate: { checked: false, matched: false } } },
  };
  applyDuplicateSignal(result, {
    checkId: 42, createdAt: '2026-12-30T00:00:00Z',
    source: 'gorgias', distance: 2, exact: false,
  });
  assert.equal(result.verdict, 'uncertain');
  assert.equal(result.uncertainRoute, 'human_review');
  assert.ok(result.riskScore >= 55);
  assert.match(result.evidenceSignals[0], /not proof of AI editing/);
  assert.equal(result.diagnostics.signals.duplicate.matched, true);
  assert.equal(result.duplicatePhoto.checkId, 42);

  const flagged = {
    verdict: 'likely_ai_edited', riskScore: 90, overallScore: 90,
    evidenceSignals: [], diagnostics: { signals: {} },
  };
  applyDuplicateSignal(flagged, { checkId: 1, distance: 0, exact: true });
  assert.equal(flagged.verdict, 'likely_ai_edited');

  const clean = {
    verdict: 'likely_real', riskScore: 5, overallScore: 5,
    evidenceSignals: [], diagnostics: { signals: {} },
  };
  applyDuplicateSignal(clean, null);
  assert.equal(clean.verdict, 'likely_real');
  assert.equal(clean.diagnostics.signals.duplicate.checked, true);
});

test('uncertain always gets a capture route', () => {
  const mismatch = { verdict: 'uncertain', uncertainRoute: 'none',
    claimConsistency: 'mismatch' };
  ensureCaptureRoute(mismatch);
  assert.equal(mismatch.uncertainRoute, 'correct_item_photo');
  assert.match(mismatch.recommendedNextStep, /correct item/);

  const thin = { verdict: 'uncertain', evidenceState: 'insufficient' };
  ensureCaptureRoute(thin);
  assert.equal(thin.uncertainRoute, 'close_up');

  const conflict = { verdict: 'uncertain', evidenceState: 'conflicting' };
  ensureCaptureRoute(conflict);
  assert.equal(conflict.uncertainRoute, 'second_angle');

  const real = { verdict: 'likely_real', uncertainRoute: 'none' };
  ensureCaptureRoute(real);
  assert.equal(real.uncertainRoute, 'none');
});

test('wiring: customer sources only, hash-only storage, admin rows', () => {
  const server = read('server.js');
  const store = read('lib/store.js');
  const admin = read('public/admin.html');
  assert.match(server, /collectSignals\(signalBuffer, mimeType\)/);
  assert.match(server, /applyDuplicateForUser\(user, result,/);
  // Admin and training handlers must not duplicate-check: benchmark
  // retests of the same photo stay uncontaminated.
  const adminHandler = server.slice(
    server.indexOf('async function handleAdminCheck'),
    server.indexOf('async function handleChecksExport'));
  assert.ok(!adminHandler.includes('applyDuplicateForUser'));
  assert.match(store, /listPhotoHashCandidates/);
  assert.match(store, /NOT IN \('admin', 'training', 'demo'\)/);
  assert.match(store, /signals: \{/);
  assert.match(store, /claimConsistencyNote/);
  assert.match(admin, /Duplicate photo/);
  assert.match(admin, /Claim consistency/);
  assert.match(admin, /Uncertain route/);
  assert.match(admin, /Metadata/);
});
