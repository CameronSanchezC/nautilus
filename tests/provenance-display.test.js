// Customer provenance display: generic verified marker only, with
// full source detail retained for admin diagnostics.
// Run: node --test tests/provenance-display.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR =
  fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-prov-display-'));
delete process.env.DATABASE_URL;

const {
  GENERIC_EDIT_MARKER,
  genericMarkerEvidence,
  sanitizeProvenanceText,
  sanitizeEvidenceList,
  publicProvenance,
  publicEngines,
  publicScanResult,
} = require('../lib/provenance-display');
const { buildEngines } = require('../lib/engines');
const { FileStore } = require('../lib/store');

const SOURCE_NAMES =
  /synthid|openai|chatgpt|gpt-image|google ai|gemini|c2pa|content credentials/i;

function legacyResult() {
  return {
    verdict: 'likely_ai_edited',
    riskScore: 90,
    summary: 'Likely AI-edited. AI stamp found in this file: OpenAI ' +
      'content credentials say OpenAI tools processed it. ' +
      'Model: ChatGPT / gpt-image.',
    evidenceSignals: [
      'AI stamp found in this file: OpenAI content credentials say ' +
        'OpenAI tools processed it. Model: ChatGPT / gpt-image.',
      'The tear edges look painted on.',
    ],
    counterIndicators: ['No SynthID marker was reported.'],
    areasToZoom: ['Check the SynthID watermark area'],
    claimRegion: 'Google AI provenance names the label.',
    claimConsistencyNote: 'ChatGPT generated the damage.',
    recommendedNextStep: 'Ask for another photo.',
    customerReply: 'Thanks for sending this over.',
    provenance: {
      checked: true,
      detected: true,
      method: 'openai',
      c2paPresent: true,
      openaiSkipped: 'ai_already_found',
      signals: [{
        source: 'synthid',
        provider: 'Google AI',
        model: 'ChatGPT / gpt-image',
        generatedAt: '2027-01-01T00:00:00Z',
      }],
    },
    engines: {
      imageForensics: {
        indicators: ['OpenAI provenance signal detected (C2PA/SynthID).'],
        counterIndicators: ['No Google AI marker found.'],
        sourceCheck: { checked: true, detected: true, method: 'openai' },
      },
      claimVerification: {
        claimConsistencyNote: 'Gemini edited the claimed area.',
      },
    },
    diagnostics: {
      recorded: true,
      passes: {
        localStamp: {
          status: 'detected', checked: true, detected: true,
          c2paPresent: true,
          signals: [{ source: 'c2pa', provider: 'Google', model: 'Imagen' }],
        },
        synth: { status: 'fired_detected', detected: true },
      },
    },
  };
}

test('generic marker evidence never names the source', () => {
  assert.strictEqual(genericMarkerEvidence({ edited: true }),
    GENERIC_EDIT_MARKER);
  assert.strictEqual(genericMarkerEvidence({ source: 'synthid' }),
    GENERIC_EDIT_MARKER);
  assert.strictEqual(genericMarkerEvidence({ edited: false }),
    'Verified AI marker found in this photo.');
});

test('public result scrubs evidence, prose, provenance, and engines', () => {
  const stored = legacyResult();
  const pub = publicScanResult(stored);
  assert.strictEqual(pub.diagnostics, undefined);
  assert.strictEqual(pub.evidenceSignals[0], GENERIC_EDIT_MARKER);
  assert.ok(pub.evidenceSignals.includes(
    'The tear edges look painted on.'));
  assert.deepStrictEqual(pub.provenance, {
    checked: true,
    detected: true,
    method: 'verified_ai_marker',
    markerPresent: true,
    signals: [{ source: 'verified_ai_marker', outcome: 'detected' }],
  });
  assert.strictEqual(
    pub.engines.imageForensics.sourceCheck.method,
    'verified_ai_marker');
  assert.ok(!SOURCE_NAMES.test(JSON.stringify(pub)),
    'no source names anywhere public: ' + JSON.stringify(pub));
  // Stored/admin object is untouched.
  assert.strictEqual(stored.provenance.method, 'openai');
  assert.strictEqual(stored.provenance.signals[0].source, 'synthid');
  assert.ok(stored.diagnostics);
});

test('undetected scans drop invented source claims, keep visual proof', () => {
  const text = sanitizeProvenanceText(
    'Likely AI-edited. OpenAI provenance signal detected. ' +
    'The stitching floats over the seam.', false);
  assert.strictEqual(text,
    'Likely AI-edited. The stitching floats over the seam.');
  assert.deepStrictEqual(sanitizeEvidenceList([
    'Google AI content credentials say Gemini edited it.',
    'No SynthID marker was found.',
    'The tear interior is flat.',
  ], false), ['The tear interior is flat.']);
  assert.deepStrictEqual(publicProvenance({
    checked: true, detected: false, method: 'openai',
    openaiSkipped: 'ai_already_found', signals: [],
  }), {
    checked: true, detected: false, method: 'ai_marker_check',
    markerPresent: false, signals: [],
  });
});

test('engines source check is generic from the start', () => {
  const engines = buildEngines(legacyResult());
  assert.strictEqual(engines.imageForensics.sourceCheck.method,
    'verified_ai_marker');
  assert.ok(!SOURCE_NAMES.test(JSON.stringify(engines)));
  const legacy = publicEngines(legacyResult().engines,
    legacyResult().provenance);
  assert.ok(!SOURCE_NAMES.test(JSON.stringify(legacy)));
});

test('dashboard history is generic, admin diagnostics retain source', async () => {
  const store = new FileStore();
  const user = await store.createUser({
    email: 'owner@example.com', passwordHash: 'x',
    name: 'Owner', company: 'Store',
  });
  const check = await store.addCheck({
    userId: user.id,
    email: user.email,
    verdict: 'likely_ai_edited',
    risk: 90,
    claimContext: 'torn label',
    result: legacyResult(),
    source: 'dashboard',
  });

  const detail = await store.getCheckDetail(user.id, check.id);
  assert.strictEqual(detail.evidence[0], GENERIC_EDIT_MARKER);
  assert.strictEqual(detail.provenance.method, 'verified_ai_marker');
  assert.strictEqual(
    detail.engines.imageForensics.sourceCheck.method,
    'verified_ai_marker');
  assert.ok(!SOURCE_NAMES.test(JSON.stringify(detail)),
    'dashboard detail leaked source: ' + JSON.stringify(detail));

  const overview = await store.adminOverview(10);
  const row = overview.recentChecks.find((c) => c.id === check.id);
  assert.ok(row, 'admin overview carries the scan');
  assert.strictEqual(row.diagnostics.passes.synth.status,
    'fired_detected');
  assert.strictEqual(
    row.diagnostics.passes.localStamp.signals[0].provider, 'Google');
  assert.strictEqual(
    row.diagnostics.passes.localStamp.signals[0].model, 'Imagen');

  const training = await store.listCustomerFeedbackChecks(10, 'all');
  const adminRow = training.find((c) => c.id === check.id);
  assert.strictEqual(adminRow.provenance.method, 'openai',
    'admin shaping retains the original method');
});
