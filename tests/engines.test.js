// Master-spec three engines, quality, manipulation type,
// counter-indicators, feedback reasons. No photo storage:
// reference/multi-image are unavailable interfaces only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const engines = require('../lib/engines');
const { FULL_FRAME_PROMPT } = require('../lib/prompts');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('three engines stay separate and visible', () => {
  const result = engines.attachEngines({
    verdict: 'likely_ai_edited', riskScore: 79,
    imageAuthenticityScore: 12, claimRegionScore: 79,
    manipulationTypes: ['ai_inpainting', 'bogus'],
    manipulationIndicatorCount: 2,
    evidenceSignals: ['Flat tear interior.'],
    counterIndicators: ['Background lighting is consistent.'],
    routing: { category: 'bags', material: 'coated_tarp',
      defectType: 'tear_hole' },
    component: 'front flap', damagePresent: true,
    evidenceState: 'manipulation_indicators',
    claimConsistency: 'matches', claimConsistencyNote: '',
    uncertainRoute: 'none',
    imageQuality: { suitableForAssessment: true, limitations: [],
      claimedAreaVisibility: 'clear' },
  }, { width: 1260, height: 900 });
  const e = result.engines;
  assert.strictEqual(e.imageForensics.wholeImageScore, 12);
  assert.strictEqual(e.imageForensics.claimRegionScore, 79);
  assert.deepStrictEqual(e.imageForensics.manipulationTypes,
    ['ai_inpainting']);
  assert.deepStrictEqual(e.imageForensics.counterIndicators,
    ['Background lighting is consistent.']);
  assert.strictEqual(e.productIntelligence.category, 'bags');
  assert.strictEqual(e.productIntelligence.component, 'front flap');
  assert.strictEqual(e.productIntelligence.physicalPlausibility,
    'questionable');
  assert.strictEqual(e.claimVerification.claimConsistency, 'matches');
  assert.strictEqual(e.imageQuality.suitability, 'suitable');
});

test('manipulation type fallback never invents a method', () => {
  assert.deepStrictEqual(engines.normalizeManipulationTypes([],
    { verdict: 'likely_ai_edited', textFindings: [] }), ['unknown']);
  assert.deepStrictEqual(engines.normalizeManipulationTypes(['none'],
    { verdict: 'likely_ai_generated', textFindings: [] }),
    ['ai_generated']);
  assert.deepStrictEqual(engines.normalizeManipulationTypes([],
    { verdict: 'likely_real',
      textFindings: [{ orientation: 'garbled' }] }),
    ['text_alteration']);
  assert.deepStrictEqual(engines.normalizeManipulationTypes([],
    { verdict: 'likely_real', textFindings: [] }), ['none']);
});

test('quality suitability from model plus dimensions', () => {
  const low = engines.normalizeImageQuality(
    { suitableForAssessment: true, limitations: ['blur', 'bogus'],
      claimedAreaVisibility: 'partial' },
    { width: 500, height: 400 });
  assert.strictEqual(low.suitability, 'limited');
  assert.deepStrictEqual(low.limitations, ['blur', 'low_resolution']);
  const hidden = engines.normalizeImageQuality(
    { suitableForAssessment: true, limitations: [],
      claimedAreaVisibility: 'not_visible' },
    { width: 1600, height: 1200 });
  assert.strictEqual(hidden.suitableForAssessment, false);
  assert.strictEqual(hidden.suitability, 'unsuitable');
  assert.ok(hidden.limitations.includes('claimed_area_not_visible'));
});

test('reference and multi-image interfaces store nothing', () => {
  const ref = engines.referenceComparisonInterface();
  const multi = engines.multiImageConsistencyInterface(null);
  assert.strictEqual(ref.status, 'unavailable');
  assert.strictEqual(multi.status, 'unavailable');
  assert.ok(ref.reason.includes('no photo is stored'));
  assert.ok(multi.reason.includes('no photos are stored'));
  assert.strictEqual(multi.duplicatePhoto.matched, false);
  const dup = engines.multiImageConsistencyInterface(
    { matched: true, checkId: 7, exact: true });
  assert.deepStrictEqual(dup.duplicatePhoto,
    { matched: true, checkId: 7, exact: true });
});

test('feedback reason codes validate', () => {
  assert.strictEqual(engines.normalizeFeedbackReason(
    'Edited_Damage_Missed'), 'edited_damage_missed');
  assert.strictEqual(engines.normalizeFeedbackReason('made_up'), '');
  assert.strictEqual(engines.normalizeFeedbackReason(''), '');
});

test('prompt, server, store, and UI wiring', () => {
  for (const field of ['"manipulationTypes"', '"counterIndicators"',
    '"component"', '"physicalPlausibility"', '"imageQuality"',
    'suitableForAssessment', 'claimedAreaVisibility',
    'Quality is not manipulation evidence']) {
    assert.ok(FULL_FRAME_PROMPT.includes(field), field);
  }
  const server = read('server.js');
  for (const line of ["require('./lib/engines')", 'attachEngines(result)',
    'diagnostics.engines = result.engines',
    'normalizeFeedbackReason(body.reasonCode)',
    'engines: publicEngines(result.engines, result.provenance)',
    "result.evidenceState = 'insufficient'"]) {
    assert.ok(server.includes(line), line);
  }
  const store = read('lib/store.js');
  for (const line of ['reason_code TEXT NOT NULL DEFAULT',
    'ADD COLUMN IF NOT EXISTS reason_code',
    'feedback_reason_code', 'user_feedback_reason_code',
    'reasonCode: row.feedback_reason_code',
    'engines: result.engines']) {
    assert.ok(store.includes(line), line);
  }
  const dash = read('public/dashboard.html');
  for (const line of ['function enginesHtml(r)', 'Image forensics',
    'Product', 'Claim evidence', 'Photo quality',
    'What supports genuine', 'feedback-reason', 'reasonCode:']) {
    assert.ok(dash.includes(line), line);
  }
  const admin = read('public/admin.html');
  for (const line of ['Manipulation type', 'Counter indicators',
    'Photo quality', 'Reference / multi', 'training-reason',
    'reasonCode:']) {
    assert.ok(admin.includes(line), line);
  }
});
