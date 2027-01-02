// No-spend scan signals: duplicate-photo hash, file-metadata
// diagnostics, and capture routing for uncertain results.
//
// Privacy contract (Cameron): photos are never stored. The only
// photo-derived values kept are a SHA-256 of the file bytes and a
// 64-bit perceptual hash (dHash), both inside admin diagnostics in
// result_json and stripped from customer/demo responses with the
// rest of diagnostics. Metadata diagnostics record presence only
// (has EXIF/XMP/ICC, format, dimensions) - never GPS, camera serial,
// timestamps, or any metadata value.
//
// A duplicate match means the same or a near-identical photo was
// scanned before on the same account/team. Reuse is a claim-risk
// signal, not proof of AI editing: it routes to human review and
// can move likely_real to uncertain, never to an AI verdict.

const crypto = require('crypto');

let sharpLib = null;
function loadSharp() {
  if (sharpLib === null) {
    try {
      sharpLib = require('sharp');
      sharpLib.cache(false);
      sharpLib.concurrency(1);
    } catch {
      sharpLib = false;
    }
  }
  return sharpLib || null;
}

const DUPLICATE_MAX_DISTANCE = 6; // of 64 dHash bits

// 64-bit difference hash: grayscale 9x8, each bit compares a pixel
// to its right neighbor. Survives resize, re-encode, and screenshots
// of the same photo; unrelated photos land far apart.
async function perceptualHash(buffer) {
  const sharp = loadSharp();
  if (!sharp || !buffer || !buffer.length) return null;
  const raw = await sharp(buffer)
    .rotate()
    .resize(9, 8, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer();
  if (raw.length < 72) return null;
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits = (bits << 1n) | (raw[y * 9 + x] > raw[y * 9 + x + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

function hammingDistanceHex(a, b) {
  if (!/^[0-9a-f]{16}$/i.test(String(a || '')) ||
      !/^[0-9a-f]{16}$/i.test(String(b || ''))) return null;
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

// candidates: [{ checkId, createdAt, source, perceptualHash }]
// Returns the closest match within threshold, or null.
function findDuplicate(hash, candidates, maxDistance) {
  const limit = Number.isFinite(maxDistance)
    ? maxDistance : DUPLICATE_MAX_DISTANCE;
  let best = null;
  for (const c of candidates || []) {
    const distance = hammingDistanceHex(hash, c && c.perceptualHash);
    if (distance === null || distance > limit) continue;
    if (!best || distance < best.distance) {
      best = {
        checkId: c.checkId != null ? c.checkId : null,
        createdAt: c.createdAt || null,
        source: c.source || null,
        distance,
        exact: distance === 0,
      };
    }
  }
  return best;
}

// Presence-only metadata diagnostics. Absence proves nothing
// (screenshots and messaging apps strip metadata from real photos),
// so this never raises or lowers a verdict by itself.
async function metadataDiagnostics(buffer, mimeType) {
  const out = {
    format: null, mimeType: mimeType || null,
    bytes: buffer ? buffer.length : 0,
    width: null, height: null, orientation: null,
    hasExif: false, hasXmp: false, hasIcc: false, hasAlpha: false,
  };
  const sharp = loadSharp();
  if (!sharp || !buffer || !buffer.length) return out;
  try {
    const meta = await sharp(buffer).metadata();
    out.format = meta.format || null;
    out.width = meta.width || null;
    out.height = meta.height || null;
    out.orientation = meta.orientation || null;
    out.hasExif = Boolean(meta.exif && meta.exif.length);
    out.hasXmp = Boolean(meta.xmp && meta.xmp.length);
    out.hasIcc = Boolean(meta.icc && meta.icc.length);
    out.hasAlpha = Boolean(meta.hasAlpha);
  } catch { /* unreadable header: presence fields stay false */ }
  return out;
}

// Hashes + metadata for one scan. Fail-soft: any failure returns
// nulls and the scan proceeds on the other signals.
async function collectSignals(buffer, mimeType) {
  const signals = {
    version: 1,
    exactHash: null,
    perceptualHash: null,
    metadata: null,
    duplicate: { checked: false, matched: false },
  };
  if (!buffer || !buffer.length) return signals;
  try {
    signals.exactHash =
      crypto.createHash('sha256').update(buffer).digest('hex');
  } catch { /* keep null */ }
  try {
    signals.perceptualHash = await perceptualHash(buffer);
  } catch { /* keep null */ }
  signals.metadata = await metadataDiagnostics(buffer, mimeType);
  return signals;
}

const CAPTURE_NEXT_STEPS = {
  close_up: 'Ask the customer for a close-up original photo of the ' +
    'claimed damage in good light before deciding.',
  second_angle: 'Ask the customer for a second-angle photo of the ' +
    'claimed damage before deciding.',
  video: 'Ask the customer for a short video moving around the ' +
    'claimed damage before deciding.',
  correct_item_photo: 'Ask the customer for a photo of the correct ' +
    'item and claimed damage before deciding.',
  human_review: 'Send this claim to human review before deciding.',
};

// Uncertain must always name a capture route, even when a later
// signal (duplicate, provenance) changed the verdict after
// arbitration assigned one.
function ensureCaptureRoute(result) {
  if (!result || result.verdict !== 'uncertain') return result;
  if (!result.uncertainRoute || result.uncertainRoute === 'none') {
    result.uncertainRoute = result.claimConsistency === 'mismatch'
      ? 'correct_item_photo'
      : result.evidenceState === 'insufficient'
        ? 'close_up' : 'second_angle';
  }
  if (CAPTURE_NEXT_STEPS[result.uncertainRoute]) {
    result.recommendedNextStep = CAPTURE_NEXT_STEPS[result.uncertainRoute];
  }
  return result;
}

// Apply a same-account duplicate match. Never creates an AI verdict:
// reuse routes to a person, with the prior scan named as evidence.
function applyDuplicateSignal(result, duplicate) {
  if (!result || typeof result !== 'object') return result;
  const signals = result.diagnostics && result.diagnostics.signals
    ? result.diagnostics.signals : null;
  if (!duplicate) {
    if (signals) signals.duplicate = { checked: true, matched: false };
    return ensureCaptureRoute(result);
  }
  if (signals) {
    signals.duplicate = { checked: true, matched: true, ...duplicate };
  }
  const when = duplicate.createdAt
    ? String(duplicate.createdAt).slice(0, 10) : 'an earlier scan';
  const bullet = 'Same or near-identical photo was scanned before on ' +
    'this account (' + when +
    (duplicate.checkId != null ? ', scan #' + duplicate.checkId : '') +
    '). Photo reuse is a claim-risk signal, not proof of AI editing.';
  const existing = (Array.isArray(result.evidenceSignals)
    ? result.evidenceSignals : [])
    .map((e) => String(e || '').trim()).filter(Boolean)
    .filter((e) => !e.startsWith('Same or near-identical photo'));
  result.evidenceSignals = [bullet, ...existing].slice(0, 4);
  result.duplicatePhoto = {
    matched: true,
    checkId: duplicate.checkId,
    createdAt: duplicate.createdAt,
    distance: duplicate.distance,
    exact: duplicate.exact,
  };
  if (result.verdict === 'likely_real') {
    result.verdict = 'uncertain';
    result.summary = 'Uncertain. ' + bullet;
    result.riskScore = Math.max(Number(result.riskScore) || 0, 55);
    result.overallScore = Math.max(
      Number(result.overallScore) || 0, result.riskScore);
  }
  if (result.verdict === 'uncertain') {
    result.uncertainRoute = 'human_review';
  }
  return ensureCaptureRoute(result);
}

module.exports = {
  DUPLICATE_MAX_DISTANCE,
  CAPTURE_NEXT_STEPS,
  perceptualHash,
  hammingDistanceHex,
  findDuplicate,
  metadataDiagnostics,
  collectSignals,
  ensureCaptureRoute,
  applyDuplicateSignal,
};
