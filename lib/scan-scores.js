// Separate photo and damage scores with deterministic arbitration.
//
// Cameron, Jan 1 2027: analyze both the damage and the overall
// picture, keep the two scores separate, give a clean photo with no
// visible damage a likely_real path instead of uncertain, and reserve
// uncertain for genuinely conflicting or insufficient evidence.
//
// Score meanings (higher = more likely manipulated):
// - imageAuthenticityScore: the overall photograph is AI-generated
//   or manipulated outside, or as a whole beyond, the claimed damage.
// - claimRegionScore: the claimed damage itself was AI-generated or
//   digitally manipulated.
// - overallScore / riskScore: arbitrated maximum of the two, raised
//   only by hard signals (garbled text, strong damage zoom, and later
//   provenance). A vague model overallScore never inflates risk on
//   its own, and an authentic photo never dilutes a damage score.

const EVIDENCE_STATES = [
  'clean_no_damage',
  'genuine_damage',
  'manipulation_indicators',
  'conflicting',
  'insufficient',
];

function clampScore(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

function normalizeEvidenceState(value) {
  const state = String(value || '').trim().toLowerCase();
  return EVIDENCE_STATES.includes(state) ? state : null;
}

function normalizeDamagePresent(value) {
  if (value === true || value === false) return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function normalizeIndicatorCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : null;
}

// Normalize the separate scores without conflating them. Legacy
// replies that only carry riskScore fill both components from it,
// because there is nothing separate to preserve.
function normalizeScanScores(result) {
  if (!result || typeof result !== 'object') return result;
  const image = clampScore(result.imageAuthenticityScore);
  const claim = clampScore(result.claimRegionScore);
  const legacy = clampScore(result.overallScore) ?? clampScore(result.riskScore) ?? 0;

  result.imageAuthenticityScore = image === null ? legacy : image;
  result.claimRegionScore = claim === null ? legacy : claim;
  result.damagePresent = normalizeDamagePresent(result.damagePresent);
  result.evidenceState = normalizeEvidenceState(result.evidenceState);
  result.manipulationIndicatorCount =
    normalizeIndicatorCount(result.manipulationIndicatorCount);

  // No visible damage means there is no manipulated damage to score.
  // A cautious model sometimes parks claimRegionScore in the middle
  // for an intact item; that conflation is what made clean real
  // photos come back uncertain.
  if (result.damagePresent === false &&
      result.evidenceState === 'clean_no_damage') {
    result.claimRegionScore = Math.min(result.claimRegionScore, 15);
  }

  result.overallScore = Math.max(
    result.imageAuthenticityScore, result.claimRegionScore);
  result.riskScore = result.overallScore;
  return result;
}

function hasBadText(result) {
  return (Array.isArray(result.textFindings) ? result.textFindings : [])
    .some((t) => t && (t.orientation === 'garbled' || t.orientation === 'mirrored'));
}

function syncOverall(result, floor) {
  result.overallScore = Math.max(
    result.imageAuthenticityScore || 0,
    result.claimRegionScore || 0,
    floor || 0);
  result.riskScore = result.overallScore;
  return result;
}

function setReal(result, path, summary, nextStep) {
  const changed = result.verdict !== 'likely_real';
  result.verdict = 'likely_real';
  result.scoreArbitration = path;
  if (changed) {
    result.summary = summary;
    if (nextStep) result.recommendedNextStep = nextStep;
    result.areasToZoom = [];
    if (path === 'clean_no_damage') result.claimRegion = '';
  }
  return syncOverall(result);
}

function setUncertain(result, path, floor) {
  const changed = result.verdict !== 'uncertain';
  result.verdict = 'uncertain';
  result.scoreArbitration = path;
  if (changed) {
    result.summary =
      'Uncertain. The photo and damage evidence conflict or is not ' +
      'sufficient to call this real or AI-edited.';
    result.recommendedNextStep =
      'Ask the customer for another clear photo of the item and the ' +
      'claimed damage, from a second angle or in different light, ' +
      'before deciding.';
  }
  return syncOverall(result, floor);
}

function setEdited(result, path, floor) {
  result.verdict = 'likely_ai_edited';
  result.scoreArbitration = path;
  return syncOverall(result, floor);
}

// Arbitrate after the text audit and damage zoom have merged, before
// provenance. Provenance remains a hard signal applied afterwards.
// Mutates and returns the result; scoreArbitration names the path
// taken so admin diagnostics can show why the verdict landed there.
function arbitrateScanResult(result, options) {
  if (!result || typeof result !== 'object') return result;
  const zoom = options && options.damageZoom ? options.damageZoom : null;
  normalizeScanScores(result);

  const zoomOverall = zoom ? clampScore(zoom.overallScore) : null;
  const zoomMax = zoom ? clampScore(zoom.maxScore) : null;
  const zoomStrong = Boolean(zoom && zoom.strongTiles >= 2 &&
    (zoomOverall || 0) >= 65);
  const zoomConflict = Boolean(zoom && !zoomStrong &&
    ((zoomOverall || 0) >= 60 || (zoomMax || 0) >= 80));

  // Hard signals first: they are independent of model caution.
  if (hasBadText(result)) {
    return setEdited(result, 'garbled_text', 78);
  }
  if (zoomStrong) {
    result.claimRegionScore = Math.max(
      result.claimRegionScore, 72, zoomOverall || 0);
    if (result.damagePresent === null) result.damagePresent = true;
    return setEdited(result, 'damage_zoom_strong');
  }

  const image = result.imageAuthenticityScore;
  const claim = result.claimRegionScore;
  const state = result.evidenceState;
  const indicators = result.manipulationIndicatorCount;
  const flagged = result.verdict === 'likely_ai_edited' ||
    result.verdict === 'likely_ai_generated';

  // A single very strong zoom tile, or a strong zoom overall that
  // misses the two-tile guardrail, conflicts with a calm full frame.
  // That is a genuine conflict, so uncertain is the honest verdict.
  if (zoomConflict && !flagged) {
    result.claimRegionScore = Math.max(
      result.claimRegionScore, Math.min(zoomOverall || 55, 65));
    const lines = (zoom.evidence && zoom.evidence.length
      ? zoom.evidence : (zoom.summary ? [zoom.summary] : []))
      .map((e) => 'Close-up scan: ' + String(e).replace(/\.*$/, '') + '.');
    const existing = (Array.isArray(result.evidenceSignals)
      ? result.evidenceSignals : []).map((e) => String(e || '').trim())
      .filter(Boolean)
      .filter((e) => !lines.includes(e));
    if (lines.length) {
      result.evidenceSignals = [...lines, ...existing].slice(0, 4);
    }
    return setUncertain(result, 'damage_zoom_conflict', 55);
  }

  // Clean no-damage path: intact item, no manipulation indicators,
  // overall photo not itself suspicious. This must not be uncertain
  // just because the claim mentioned damage the photo does not show.
  if (result.damagePresent === false && state === 'clean_no_damage' &&
      image < 40 && !flagged) {
    return setReal(
      result, 'clean_no_damage',
      'Likely real. No claimed damage is visible in this photo and ' +
        'the overall photo shows no meaningful manipulation indicators.',
      'If damage was claimed, ask the customer for a photo that ' +
        'actually shows the damaged area before deciding.');
  }

  // Genuine-damage path: damage is present and physically coherent,
  // both scores calm. Model caution alone does not make it uncertain.
  if (result.damagePresent === true && state === 'genuine_damage' &&
      image < 40 && claim < 40 && !flagged) {
    return setReal(
      result, 'genuine_damage',
      'Likely real. The visible damage behaves like genuine physical ' +
        'damage and the overall photo shows no meaningful ' +
        'manipulation indicators.');
  }

  // Strong component score: flag only when the verdict already flags
  // or the two-independent-indicator threshold is explicitly met.
  // Otherwise the score and verdict conflict, which is uncertain.
  if (image >= 60 || claim >= 60) {
    if (flagged) {
      result.scoreArbitration =
        claim >= image ? 'damage_score_flag' : 'photo_score_flag';
      return syncOverall(result);
    }
    if (state === 'manipulation_indicators' &&
        indicators !== null && indicators >= 2) {
      return setEdited(result, 'two_indicator_threshold');
    }
    return setUncertain(result, 'score_verdict_conflict');
  }

  // A flag with no component score behind it does not meet the
  // evidence threshold. Conflict, so uncertain, never a silent real.
  if (flagged) {
    return setUncertain(result, 'flag_without_score');
  }

  // Explicitly conflicting or insufficient evidence is exactly what
  // uncertain is for, even when the scores happen to sit low.
  if (state === 'conflicting' || state === 'insufficient') {
    return setUncertain(result, 'evidence_' + state);
  }

  // Mixed-evidence band on either separate score: review, uncertain.
  if (image >= 40 || claim >= 40) {
    return setUncertain(result, 'mixed_evidence_band');
  }

  // Both scores calm and no conflict declared: real, even if the
  // model hedged with uncertain.
  return setReal(
    result, 'both_scores_calm',
    'Likely real. Neither the overall photo nor the claimed damage ' +
      'shows meaningful manipulation indicators.');
}

module.exports = {
  EVIDENCE_STATES,
  clampScore,
  normalizeScanScores,
  arbitrateScanResult,
};
