// Damage zoom pass tests. Run: node --test tests/damage-zoom.test.js
// Synthetic image + stub model replies only. No live calls.
const test = require('node:test');
const assert = require('node:assert');
const {
  DAMAGE_ZOOM_PROMPT, makeDamageTiles, normalizeDamageZoom, applyDamageZoom,
} = require('../lib/damage-zoom');
const { buildDamageZoomPrompt } = require('../lib/prompts');

function zoomReply(scores, overall) {
  return {
    tiles: scores.map((score, i) => ({
      tile: i + 1, score,
      evidence: score >= 60 ? 'threads float over the seam with no shadow' : 'clean',
    })),
    overallScore: overall,
    summary: 'Damage looks painted on.',
  };
}

function realResult() {
  return {
    verdict: 'likely_real', riskScore: 10, summary: 'Looks real.',
    evidenceSignals: ['Clean photo.'], textFindings: [],
    areasToZoom: [], claimRegion: '',
    recommendedNextStep: 'Proceed.', customerReply: 'Thanks.',
  };
}

test('tiles: 3x3 overlapping grid at 800px wide', async () => {
  const sharp = require('sharp');
  const img = await sharp({
    create: { width: 1280, height: 960, channels: 3, background: { r: 30, g: 30, b: 30 } },
  }).jpeg().toBuffer();
  const tiles = await makeDamageTiles(img, 1280, 960);
  assert.strictEqual(tiles.length, 9);
  assert.strictEqual(tiles[0].label, 'top-left');
  assert.strictEqual(tiles[4].label, 'center');
  assert.strictEqual(tiles[8].label, 'bottom-right');
  for (const tile of tiles) {
    assert.strictEqual(tile.width, 800);
    assert.ok(tile.base64.length > 100);
  }
});

test('prompt forces anchor, shadow, crossing, dark-on-dark audit', () => {
  const DAMAGE_ZOOM_PROMPT = buildDamageZoomPrompt('loose stitching on shorts seam');
  // Cameron shorts pair tuning (detector/docs/CAMERON_SHORTS_PAIR.md):
  // naming signs in a list was not enough, Luna must trace ends,
  // compare shadows in-tile, test fold crossings, and state the
  // audit result in evidence even on a low score.
  for (const needle of [
    'Anchor audit', 'trace threads, cracks, scratches end to end', 'stitch hole',
    'Shadow audit', 'raised damage with no shadow',
    'Crossing audit', 'without deflecting, darkening, or breaking',
    'Dark-on-dark warning', 'low contrast on dark material is not evidence of real',
    'even when scored low',
    'scores under 35 even when severe or messy',
  ]) {
    assert.ok(DAMAGE_ZOOM_PROMPT.includes(needle), 'prompt missing: ' + needle);
  }
  assert.ok(!DAMAGE_ZOOM_PROMPT.includes('—'), 'no em dashes in product prompt');
});

test('prompt forces box tape, cavity, geometry, crack audits', () => {
  const DAMAGE_ZOOM_PROMPT = buildDamageZoomPrompt('torn box packaging tape');
  // Cameron box pair tuning (detector/docs/CAMERON_BOX_PAIR.md):
  // torn corner under unbroken tape, flat brown hole, intact
  // geometry, painted cracks. OG guard: tape scuffs and a small
  // slit alone must not flag real carrier damage.
  for (const needle of [
    'Tape continuity audit', 'crossing a tear or hole unbroken',
    'real force tears, stretches, lifts, or terminates film',
    'Each failed audit is one indicator only',
    'Cavity depth audit', 'corrugated fluting', 'occlusion gradient',
    'flat evenly lit shapes contradict genuine',
    'Geometry displacement audit', 'collapses corners',
    'straight edges and undistorted print contradict genuine',
    'Crack displacement audit', 'widen, lift, branch, and break print or tape',
    'thin uniform lines over tape and print contradict genuine',
    'Packaging lines state tape and depth results',
    'Tape continuity audit',
    'packaging with torn film, fluted depth, displaced corners',
  ]) {
    assert.ok(DAMAGE_ZOOM_PROMPT.includes(needle), 'prompt missing: ' + needle);
  }
});

test('normalize rejects unusable replies', () => {
  assert.strictEqual(normalizeDamageZoom(null), null);
  assert.strictEqual(normalizeDamageZoom({ verdict: 'likely_real' }), null);
  assert.strictEqual(normalizeDamageZoom({ tiles: [{ tile: 1, score: 90 }] }), null);
});

test('two strong tiles flag a real verdict as AI-edited', () => {
  const zoom = normalizeDamageZoom(zoomReply([10, 20, 15, 85, 78, 12, 30, 25, 10], 82));
  assert.strictEqual(zoom.strongTiles, 2);
  const result = applyDamageZoom(realResult(), zoom);
  assert.strictEqual(result.verdict, 'likely_ai_edited');
  assert.ok(result.riskScore >= 72);
  assert.ok(result.evidenceSignals[0].startsWith('Close-up scan:'));
  assert.strictEqual(result.damageZoom.maxTileScore, 85);
});

test('one very strong tile alone only moves to review', () => {
  const zoom = normalizeDamageZoom(zoomReply([10, 20, 15, 88, 40, 12, 30, 25, 10], 70));
  const result = applyDamageZoom(realResult(), zoom);
  assert.strictEqual(result.verdict, 'uncertain');
  assert.ok(result.riskScore >= 55 && result.riskScore < 72);
});

test('weak zoom scores change nothing', () => {
  const zoom = normalizeDamageZoom(zoomReply([10, 20, 15, 35, 40, 12, 30, 25, 10], 30));
  const result = applyDamageZoom(realResult(), zoom);
  assert.strictEqual(result.verdict, 'likely_real');
  assert.strictEqual(result.riskScore, 10);
});

test('zoom never lowers an existing flag', () => {
  const flagged = realResult();
  flagged.verdict = 'likely_ai_edited';
  flagged.riskScore = 90;
  const zoom = normalizeDamageZoom(zoomReply([5, 5, 5, 5, 5, 5, 5, 5, 5], 5));
  const result = applyDamageZoom(flagged, zoom);
  assert.strictEqual(result.verdict, 'likely_ai_edited');
  assert.strictEqual(result.riskScore, 90);
});
