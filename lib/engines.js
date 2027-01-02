// Master-spec three-engine result layer (Jan 1, 2027).
//
// Cameron: no photo storage. This module only reshapes metadata
// already produced by a scan (scores, routing, evidence text,
// presence-only file metadata, hashes in diagnostics). It never
// receives, stores, or returns photo bytes.
//
// Engines stay separate so a disagreement is visible instead of
// hidden inside one score:
//   A. imageForensics     - whole photo + claimed region manipulation
//   B. productIntelligence- category/material/defect/plausibility
//   C. claimVerification  - does the photo support the stated claim
// Reference-image comparison and multi-image consistency are
// interfaces only for now: they report unavailable and accept no
// images, so nothing new is stored. Duplicate-photo reuse (hash
// only, same account) already exists in lib/signals.js.
//
// Engines are customer-visible, so the source check is generic:
// checked/detected plus a verified-marker method, never the
// vendor, model, or marker technology. Full source detail stays
// in admin diagnostics (lib/provenance-display.js owns the rule).
const { sanitizeEvidenceList, sanitizeProvenanceText } =
  require('./provenance-display');

const MANIPULATION_TYPES = [
  'none', 'ai_inpainting', 'ai_generated', 'compositing',
  'cloning', 'retouching', 'text_alteration', 'unknown',
];
const QUALITY_LIMITATIONS = [
  'blur', 'low_resolution', 'compression', 'glare', 'crop',
  'screenshot', 'obstruction', 'claimed_area_not_visible',
  'poor_lighting',
];
const CLAIMED_AREA_VISIBILITY = ['clear', 'partial', 'not_visible', 'unclear'];
const PHYSICAL_PLAUSIBILITY = ['plausible', 'unclear', 'questionable'];

// Agent/customer feedback reason codes (master spec: mark correct,
// incorrect, or inconclusive with a reason). Stored as a short code
// next to the existing label + free-text note; never photo data.
const FEEDBACK_REASON_CODES = [
  '', 'genuine_damage_flagged', 'edited_damage_missed',
  'clean_photo_uncertain', 'claim_mismatch', 'text_false_alarm',
  'poor_photo_quality', 'duplicate_photo', 'other',
];

function cleanList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const text = String(item == null ? '' : item).trim().slice(0, maxLength);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeManipulationTypes(value, result) {
  const picked = (Array.isArray(value) ? value : [])
    .map((v) => String(v || '').trim().toLowerCase())
    .filter((v) => MANIPULATION_TYPES.includes(v));
  const unique = [...new Set(picked)].slice(0, 4);
  if (unique.length && !(unique.length === 1 && unique[0] === 'none' &&
      result && (result.verdict === 'likely_ai_edited' ||
        result.verdict === 'likely_ai_generated'))) {
    return unique;
  }
  // Deterministic fallback: name only what the verdict itself says,
  // never invent a specific editing method.
  const badText = (Array.isArray(result && result.textFindings)
    ? result.textFindings : [])
    .some((t) => t && (t.orientation === 'garbled' ||
      t.orientation === 'mirrored'));
  if (badText) return ['text_alteration'];
  if (result && result.verdict === 'likely_ai_generated') {
    return ['ai_generated'];
  }
  if (result && result.verdict === 'likely_ai_edited') return ['unknown'];
  return ['none'];
}

function normalizeCounterIndicators(value) {
  return cleanList(value, 4, 220);
}

// Quality suitability: model judgment merged with deterministic
// file facts (dimensions only). Limitations never raise a
// manipulation score; unsuitable quality routes to a better photo.
function normalizeImageQuality(value, metadata) {
  const raw = value && typeof value === 'object' ? value : {};
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  const limitations = (Array.isArray(raw.limitations) ? raw.limitations : [])
    .map((v) => String(v || '').trim().toLowerCase())
    .filter((v) => QUALITY_LIMITATIONS.includes(v));
  const width = Number(meta.width) || null;
  const height = Number(meta.height) || null;
  const minSide = width && height ? Math.min(width, height) : null;
  if (minSide && minSide < 640 && !limitations.includes('low_resolution')) {
    limitations.push('low_resolution');
  }
  let visibility = String(raw.claimedAreaVisibility || '')
    .trim().toLowerCase();
  if (!CLAIMED_AREA_VISIBILITY.includes(visibility)) visibility = 'unclear';
  if (visibility === 'not_visible' &&
      !limitations.includes('claimed_area_not_visible')) {
    limitations.push('claimed_area_not_visible');
  }
  let suitable = typeof raw.suitableForAssessment === 'boolean'
    ? raw.suitableForAssessment : null;
  if (suitable === null) {
    suitable = visibility === 'not_visible' || (minSide && minSide < 320)
      ? false : true;
  }
  if (visibility === 'not_visible') suitable = false;
  const suitability = !suitable ? 'unsuitable'
    : limitations.length ? 'limited' : 'suitable';
  return {
    suitableForAssessment: suitable,
    suitability,
    claimedAreaVisibility: visibility,
    limitations: [...new Set(limitations)].slice(0, 6),
    width, height,
  };
}

function normalizePhysicalPlausibility(value, result) {
  const v = String(value || '').trim().toLowerCase();
  if (PHYSICAL_PLAUSIBILITY.includes(v)) return v;
  const state = result && result.evidenceState;
  if (state === 'genuine_damage' || state === 'clean_no_damage') {
    return 'plausible';
  }
  if (state === 'manipulation_indicators') return 'questionable';
  return 'unclear';
}

// Later interfaces only. They deliberately accept no image input
// and store nothing; callers get an explicit unavailable status
// instead of a silent omission.
function referenceComparisonInterface() {
  return {
    status: 'unavailable',
    reason: 'No reference image was supplied with this scan. ' +
      'Reference comparison is not enabled yet; no photo is stored.',
  };
}
function multiImageConsistencyInterface(duplicate) {
  return {
    status: 'unavailable',
    reason: 'Only one photo was assessed. Multi-image consistency ' +
      'is not enabled yet; no photos are stored.',
    duplicatePhoto: duplicate && duplicate.matched
      ? { matched: true, checkId: duplicate.checkId || null,
          exact: Boolean(duplicate.exact) }
      : { matched: false },
  };
}

function buildEngines(result, metadata) {
  const r = result && typeof result === 'object' ? result : {};
  const routing = r.routing && typeof r.routing === 'object'
    ? r.routing : {};
  const quality = normalizeImageQuality(r.imageQuality, metadata);
  const manipulationTypes = normalizeManipulationTypes(
    r.manipulationTypes, r);
  const counterIndicators = normalizeCounterIndicators(
    r.counterIndicators);
  const duplicate = r.duplicatePhoto && r.duplicatePhoto.matched
    ? r.duplicatePhoto : null;
  return {
    imageForensics: {
      outcome: r.verdict || 'uncertain',
      wholeImageScore: Number.isFinite(r.imageAuthenticityScore)
        ? Math.round(r.imageAuthenticityScore) : null,
      claimRegionScore: Number.isFinite(r.claimRegionScore)
        ? Math.round(r.claimRegionScore) : null,
      manipulationTypes,
      manipulationIndicatorCount:
        Number.isFinite(r.manipulationIndicatorCount)
          ? Math.round(r.manipulationIndicatorCount) : null,
      indicators: sanitizeEvidenceList(
        cleanList(r.evidenceSignals, 4, 220),
        Boolean(r.provenance && r.provenance.detected)),
      counterIndicators: sanitizeEvidenceList(counterIndicators,
        Boolean(r.provenance && r.provenance.detected),
        { generic: false }),
      region: r.damageLocation && typeof r.damageLocation === 'object'
        ? r.damageLocation : null,
      sourceCheck: r.provenance && typeof r.provenance === 'object'
        ? {
          checked: Boolean(r.provenance.checked),
          detected: Boolean(r.provenance.detected),
          method: r.provenance.detected ? 'verified_ai_marker'
            : r.provenance.checked ? 'ai_marker_check' : null,
        }
        : { checked: false, detected: false, method: null },
    },
    productIntelligence: {
      category: String(routing.category || 'other').slice(0, 60),
      material: String(routing.material || 'unknown').slice(0, 60),
      defectType: String(routing.defectType || 'other').slice(0, 60),
      component: String(r.component || '').trim().slice(0, 120) || null,
      damagePresent: typeof r.damagePresent === 'boolean'
        ? r.damagePresent : null,
      physicalPlausibility: normalizePhysicalPlausibility(
        r.physicalPlausibility, r),
    },
    claimVerification: {
      claimConsistency: r.claimConsistency || 'unclear',
      claimConsistencyNote: sanitizeProvenanceText(
        String(r.claimConsistencyNote || '').trim().slice(0, 300),
        Boolean(r.provenance && r.provenance.detected),
        { generic: false }),
      evidenceState: r.evidenceState || null,
      uncertainRoute: r.uncertainRoute || 'none',
      referenceComparison: referenceComparisonInterface(),
      multiImageConsistency: multiImageConsistencyInterface(duplicate),
    },
    imageQuality: quality,
  };
}

// Attach normalized fields + engines to a finished result. Safe to
// call again after a later signal (duplicate, provenance) changes
// the verdict, so the visible engines never disagree with it.
function attachEngines(result, metadata) {
  if (!result || typeof result !== 'object') return result;
  const meta = metadata ||
    (result.diagnostics && result.diagnostics.signals &&
      result.diagnostics.signals.metadata) || null;
  result.manipulationTypes = normalizeManipulationTypes(
    result.manipulationTypes, result);
  result.counterIndicators = normalizeCounterIndicators(
    result.counterIndicators);
  result.physicalPlausibility = normalizePhysicalPlausibility(
    result.physicalPlausibility, result);
  result.component = String(result.component || '').trim().slice(0, 120);
  result.imageQuality = normalizeImageQuality(result.imageQuality, meta);
  result.engines = buildEngines(result, meta);
  return result;
}

function normalizeFeedbackReason(value) {
  const v = String(value || '').trim().toLowerCase();
  return FEEDBACK_REASON_CODES.includes(v) ? v : '';
}

module.exports = {
  MANIPULATION_TYPES,
  QUALITY_LIMITATIONS,
  CLAIMED_AREA_VISIBILITY,
  PHYSICAL_PLAUSIBILITY,
  FEEDBACK_REASON_CODES,
  normalizeManipulationTypes,
  normalizeCounterIndicators,
  normalizeImageQuality,
  normalizePhysicalPlausibility,
  referenceComparisonInterface,
  multiImageConsistencyInterface,
  buildEngines,
  attachEngines,
  normalizeFeedbackReason,
};
