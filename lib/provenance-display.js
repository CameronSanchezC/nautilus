// Customer-facing provenance display (Jan 1, 2027).
//
// Cameron: hide which marker/source found the AI edit on every
// customer, demo, dashboard, API, and Gorgias surface. Customers
// see one generic verified-marker line; the full source, provider,
// model, and pass detail stays in admin diagnostics and the stored
// admin result only. This module is the single sanitizer for that
// boundary, including legacy stored results that still carry the
// old source-naming evidence text.

const GENERIC_EDIT_MARKER =
  'Verified AI edit marker found in this photo.';
const GENERIC_AI_MARKER =
  'Verified AI marker found in this photo.';

// Strong provenance terms always identify the source/method. A
// provider name only counts when the same sentence ties it to a
// marker, metadata, or AI processing, so ordinary visible brand
// text in a photo is not erased.
const STRONG_SOURCE_CLAIM =
  /\b(synthid|c2pa|content credentials|provenance|ai stamp|hidden file data)\b/i;
const PROVIDER_NAME =
  /\b(openai|chatgpt|gpt[-\s]?image|google(?:\s+ai)?|gemini|imagen|nano\s+banana|adobe\s+firefly|midjourney|stable\s+diffusion|dall[-\s.]?e)\b/i;
const PROVIDER_CONTEXT =
  /\b(marker|stamp|credentials?|metadata|watermark|processed|generated|edited|created|made|tools?|signal|detected|found|names?|model|provider|source)\b/i;
const SOURCE_DETAIL_LINE =
  /^\s*(model|provider|source|generated(?:\s+at)?)\s*:/i;
const NEGATIVE_CLAIM =
  /\b(no|not|never|none|without)\b[^.]{0,60}\b(marker|stamp|provenance|credentials?|synthid|c2pa|detected|found)\b/i;

function isSourceClaim(text) {
  const s = String(text || '');
  return STRONG_SOURCE_CLAIM.test(s) || SOURCE_DETAIL_LINE.test(s) ||
    (PROVIDER_NAME.test(s) && PROVIDER_CONTEXT.test(s));
}

function genericMarkerEvidence(signal) {
  return signal && signal.edited === false
    ? GENERIC_AI_MARKER
    : GENERIC_EDIT_MARKER;
}

// Sentence-level cleanup for summaries and other prose. A positive
// source claim becomes the generic marker line only when a marker
// was actually detected; otherwise the claim is dropped, never
// upgraded into evidence the scan did not find.
function sanitizeProvenanceText(value, detected, { generic = true } = {}) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  const out = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const clean = sentence.trim();
    if (!clean) continue;
    if (!isSourceClaim(clean)) {
      out.push(clean);
    } else if (generic && detected && !NEGATIVE_CLAIM.test(clean)) {
      if (!out.includes(GENERIC_EDIT_MARKER) &&
          !out.includes(GENERIC_AI_MARKER)) {
        out.push(GENERIC_EDIT_MARKER);
      }
    }
  }
  return out.join(' ').trim();
}

function sanitizeEvidenceList(value, detected, { generic = true } = {}) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    const text = String(item == null ? '' : item).trim();
    if (!text) continue;
    if (isSourceClaim(text)) {
      if (generic && detected && !NEGATIVE_CLAIM.test(text) &&
          !out.includes(GENERIC_EDIT_MARKER) &&
          !out.includes(GENERIC_AI_MARKER)) {
        out.push(GENERIC_EDIT_MARKER);
      }
      continue;
    }
    out.push(text);
  }
  return out;
}

// Public provenance shape: checked/detected only, with a generic
// method. No provider, model, source, timestamp, or vendor-named
// skip field ever leaves the server on a customer surface.
function publicProvenance(provenance) {
  if (!provenance || typeof provenance !== 'object') return null;
  const checked = Boolean(provenance.checked);
  const detected = Boolean(provenance.detected);
  return {
    checked,
    detected,
    method: detected ? 'verified_ai_marker'
      : checked ? 'ai_marker_check' : 'disabled',
    markerPresent: detected,
    signals: detected
      ? [{ source: 'verified_ai_marker', outcome: 'detected' }]
      : [],
  };
}

function cloneJson(value) {
  if (!value || typeof value !== 'object') return value || null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

// Engines are customer-visible (dashboard/API), including legacy
// stored copies: generic sourceCheck, sanitized indicator text.
function publicEngines(engines, provenance) {
  const copy = cloneJson(engines);
  if (!copy || typeof copy !== 'object') return null;
  const detected = Boolean(
    (provenance && provenance.detected) ||
    (copy.imageForensics && copy.imageForensics.sourceCheck &&
      copy.imageForensics.sourceCheck.detected));
  const photoAnalysis = copy.imageForensics;
  if (photoAnalysis && typeof photoAnalysis === 'object') {
    const prior = photoAnalysis.sourceCheck &&
      typeof photoAnalysis.sourceCheck === 'object'
      ? photoAnalysis.sourceCheck : {};
    const checked = Boolean(
      (provenance && provenance.checked) || prior.checked);
    photoAnalysis.sourceCheck = {
      checked,
      detected,
      method: detected ? 'verified_ai_marker'
        : checked ? 'ai_marker_check' : null,
    };
    photoAnalysis.indicators =
      sanitizeEvidenceList(photoAnalysis.indicators, detected);
    photoAnalysis.counterIndicators = sanitizeEvidenceList(
      photoAnalysis.counterIndicators, detected, { generic: false });
  }
  const claim = copy.claimVerification;
  if (claim && typeof claim === 'object') {
    claim.claimConsistencyNote = sanitizeProvenanceText(
      claim.claimConsistencyNote, detected, { generic: false });
  }
  return copy;
}

// Whole customer/demo result: diagnostics removed, provenance and
// engines generic, every prose field scrubbed of source claims.
// The stored/admin result object itself is never mutated.
function publicScanResult(result) {
  const copy = cloneJson(result);
  if (!copy || typeof copy !== 'object') return copy;
  delete copy.diagnostics;
  const detected = Boolean(copy.provenance && copy.provenance.detected);
  copy.summary = sanitizeProvenanceText(copy.summary, detected);
  copy.evidenceSignals =
    sanitizeEvidenceList(copy.evidenceSignals, detected);
  copy.counterIndicators = sanitizeEvidenceList(
    copy.counterIndicators, detected, { generic: false });
  copy.areasToZoom = sanitizeEvidenceList(
    copy.areasToZoom, detected, { generic: false });
  copy.claimRegion = sanitizeProvenanceText(
    copy.claimRegion, detected, { generic: false });
  copy.claimConsistencyNote = sanitizeProvenanceText(
    copy.claimConsistencyNote, detected, { generic: false });
  copy.recommendedNextStep = sanitizeProvenanceText(
    copy.recommendedNextStep, detected, { generic: false });
  copy.customerReply = sanitizeProvenanceText(
    copy.customerReply, detected, { generic: false });
  copy.engines = publicEngines(copy.engines, copy.provenance);
  copy.provenance = publicProvenance(copy.provenance);
  return copy;
}

module.exports = {
  GENERIC_EDIT_MARKER,
  GENERIC_AI_MARKER,
  isSourceClaim,
  genericMarkerEvidence,
  sanitizeProvenanceText,
  sanitizeEvidenceList,
  publicProvenance,
  publicEngines,
  publicScanResult,
};
