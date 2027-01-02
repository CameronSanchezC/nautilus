const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const { routeClaim, normalizeRouting, taxonomyKey,
  classifyBenchmarkOutcome, CATEGORIES, MATERIALS, DEFECTS,
  ERROR_BUCKETS } = require('../lib/taxonomy');
const { buildFullFramePrompt, buildDamageZoomPrompt,
  FULL_FRAME_PROMPT } = require('../lib/prompts');
const server = fs.readFileSync(
  path.join(__dirname, '..', 'server.js'), 'utf8');

test('claim routing category material defect modules', () => {
  let r = routeClaim('customer says the shorts arrived with a stain');
  assert.strictEqual(r.category, 'apparel');
  assert.strictEqual(r.defectType, 'stain_spill');
  assert.deepStrictEqual(r.modules, ['stain']);
  r = routeClaim('bag arrived with a tear in the flap');
  assert.strictEqual(r.category, 'bags');
  assert.strictEqual(r.defectType, 'tear_hole');
  assert.deepStrictEqual(r.modules, ['tear']);
  r = routeClaim('cup arrived cracked');
  assert.strictEqual(r.material, 'ceramic');
  assert.strictEqual(r.defectType, 'crack_break');
  r = routeClaim('');
  assert.deepStrictEqual(r.modules, ['generic']);
  assert.ok(CATEGORIES.includes(r.category));
  assert.ok(MATERIALS.includes(r.material));
  assert.ok(DEFECTS.includes(r.defectType));
});

test('routed prompts compact, only relevant modules', () => {
  const stain = buildFullFramePrompt('shorts stain');
  assert.ok(stain.includes('Absorption and wicking audit'));
  assert.ok(!stain.includes('Fray-edge uniformity audit'));
  assert.ok(!stain.includes('Tape continuity audit'));
  assert.ok(stain.length < 14500, stain.length);
  const tear = buildFullFramePrompt('bag tear flap');
  assert.ok(tear.includes('Material-appropriate edge audit'));
  assert.ok(!tear.includes('Absorption and wicking audit'));
  assert.ok(buildDamageZoomPrompt('cup cracked').length < 11000);
  assert.ok(FULL_FRAME_PROMPT.length < 14000);
  for (const n of ['"routing"', 'category', 'material', 'defectType',
    'stain_spill', 'coated_tarp']) assert.ok(stain.includes(n), n);
});

test('structured routing validated, fallback to claim route', () => {
  const fb = routeClaim('bag tear');
  let r = normalizeRouting(
    { category: 'bags', material: 'coated_tarp', defectType: 'tear_hole' }, fb);
  assert.strictEqual(taxonomyKey(r), 'bags/coated_tarp/tear_hole');
  r = normalizeRouting(
    { category: 'nope', material: 'x', defectType: 'y' }, fb);
  assert.strictEqual(r.category, 'bags');
  assert.strictEqual(r.defectType, 'tear_hole');
});

test('benchmark taxonomy error buckets', () => {
  assert.strictEqual(classifyBenchmarkOutcome('ai_edited',
    { verdict: 'likely_real' }), 'edited_missed');
  assert.strictEqual(classifyBenchmarkOutcome('ai_edited',
    { verdict: 'uncertain' }), 'edited_uncertain');
  assert.strictEqual(classifyBenchmarkOutcome('real_clean',
    { verdict: 'uncertain' }), 'clean_uncertain');
  assert.strictEqual(classifyBenchmarkOutcome('real_damaged',
    { verdict: 'likely_ai_edited' }), 'genuine_flagged');
  assert.strictEqual(classifyBenchmarkOutcome('real_damaged',
    { verdict: 'likely_real' }), 'correct');
  for (const b of ['edited_missed', 'clean_uncertain',
    'genuine_flagged']) assert.ok(ERROR_BUCKETS.includes(b));
});

test('server wiring routed prompts and diagnostics', () => {
  assert.ok(server.includes('buildFullFramePrompt(claimContext)'));
  assert.ok(server.includes('buildDamageZoomPrompt(claimContext)'));
  assert.ok(server.includes('diagnostics.routing = result.routing'));
  assert.ok(server.includes('diagnostics.taxonomyKey'));
  assert.ok(server.includes("require('./lib/taxonomy')"));
});
