// Damage zoom pass.
//
// Pass 1 sees the whole photo downscaled, so small painted damage
// (loose stitching, a thin crack, a faint stain) can look plausible
// at full-frame size and read as real. This pass crops the prepared
// image into a 3x3 grid of overlapping tiles (each half the frame
// wide) and asks the vision model to inspect every tile up close for
// damage that was painted on rather than physically present.
//
// Everything here is best-effort: if sharp is missing, cropping
// fails, or the model call errors, callers fall back to the other
// passes. The guardrail is deliberately conservative because tile
// scores alone false-flag real photos: a single strong tile only
// moves a scan to review, and flagging needs strong evidence in at
// least two overlapping tiles.

const DAMAGE_ZOOM_PROMPT = `You are Nautilus localized damage authenticity analysis system and the damage-zoom pass of Nautilus, a forensic photo scanner. You are provided with nine overlapping zoomed tiles from one customer-submitted photograph, in reading order: tile 1 top-left, tile 2 top-center, tile 3 top-right, tile 4 middle-left, tile 5 center, tile 6 middle-right, tile 7 bottom-left, tile 8 bottom-center, tile 9 bottom-right. Tiles overlap, so same damage may appear in several tiles. Only responsibility: determine whether claimed damage appears physically genuine or digitally introduced into an authentic photograph. Surrounding photograph may be completely authentic while damage itself is artificially generated. Do not judge entire photograph and do not let authentic surrounding material dilute suspicious claim-region evidence. Focus exclusively on claimed damage and its interaction with surrounding material. Ignore printed text; another pass audits text.

1. Damage region analysis: Identify every tile containing claimed damage. Examine damage itself and compare against nearby undamaged material. Look for differences in texture and photographic detail, inconsistent sharpness or grain, unnatural blending, artificial-looking edges, repeated or synthetic texture, inconsistent lighting, missing physical depth, and damage layered onto original surface. Pay particular attention to transition between damaged and undamaged material. A convincing damage pattern can still contain subtle inconsistencies at its boundaries.
2. Physical attachment, shadow, lighting, texture, and boundary audits: trace damage beginning to end; compare shadow direction and softness, surface depth, highlights, reflections, and light interaction; compare weave, grain, sharpness, smooth patches, blurred or melted boundaries, repeated texture, and synthetic detail. Determine whether damage was generated independently and blended into original photograph. Realistic lighting alone does not establish authenticity. Account for image resolution and visibility, and do not invent missing shadows, attachment points, texture inconsistencies, or other visual characteristics.
3. Material-specific audit: Fabric threads follow weave with believable attachment, tears show realistic deformation, fraying interacts with stitching, folds influence damage naturally. Plastic cracks show realistic displacement, scratches interrupt texture, broken edges keep believable geometry. Packaging torn cardboard shows depth and displaced material, tape interacts naturally, holes have believable interior walls and shadows, printed graphics respond naturally to deformation. Liquids and stains interact with underlying material, pool and reflect naturally, edges behave consistently with gravity and surface properties.

Real damage behaves physically. Loose threads attach at both ends or fray from a seam, cast tiny shadows, and follow the fabric weave. Tears fray and stretch. Cracks follow the material, branch, and catch light on their edges. Stains soak in unevenly, darken edges, and follow gravity and fabric folds. Dents bend reflections smoothly. Scratches interrupt surface texture consistently.

Painted AI damage sits on top of the scene instead of in it. Warning signs:
- Threads, cracks, or scratches that float over the surface with no shadow, end in mid-air, vanish into the material, or cross seams and folds without bending.
- Damage edges that smear, melt, or blur into the surrounding texture, or a halo of smoothed detail around the damage.
- Texture inside the damage that repeats, warps, or does not match the weave, grain, or pattern around it.
- Damage that ignores lighting: no shadow where one belongs, highlights on the wrong side, or reflections that pass through the damage unchanged.
- Geometry that melts where damage meets an edge, seam, strap, or molded shape.

Before scoring any tile that contains damage, run this audit on the damage itself. Do not score from a general impression that damage near a seam or edge must be a real defect.
1. Anchor audit: for any loose thread, crack, or scratch, trace it end to end and name where each end attaches. If either end ends in mid-air, disappears into flat material, or has no stitch hole, fray point, or break point it grows from, that is painted damage: score that tile 60 or higher.
2. Shadow audit: compare the damage against real raised features in the same tile, like elastic ridges, a drawstring, straps, or fold edges. Those cast soft shadows. If the damage is the only raised feature in the tile with no shadow at all, score that tile 60 or higher.
3. Crossing audit: a thread, crack, or scratch that crosses a seam, fold, or crease in a straight line without deflecting, darkening inside the crease, or breaking at the fold is painted, not physical: score that tile 60 or higher.
For packaging damage (box, mailer, carton, tape, label, shrink wrap), also run these audits before scoring:
4. Tape continuity audit: if clear tape, shrink wrap, film, or a label crosses the damaged area unbroken, glossy, and undistorted, bridging a tear or hole under it, the damage under it is painted. Real force that rips board tears, stretches, lifts, or terminates the film at the hole, leaving torn flaps or a film edge. Unbroken film over torn board: score that tile 60 or higher. Tape scuffs, wrinkles, or a small slit by themselves are not evidence of fake.
5. Cavity depth audit: a hole, puncture, or torn opening must show depth: dark interior, inner walls, corrugated fluting, torn board thickness, and an occlusion shadow gradient. A flat, evenly lit brown or grey shape with no depth, no inner wall, and no fluting is painted on the surface: score that tile 60 or higher.
6. Geometry displacement audit: torn or crushed corners deform the package. Edge lines bend, corners collapse or displace, faces dent inward, and nearby print distorts. A tear or hole with perfectly straight edges, a square intact corner, and undistorted print right up to the damage, with nothing displaced, is painted: score that tile 60 or higher.
7. Crack displacement audit: cracks and creases in board must displace the surface and break print, tape, or coating along their length, widening, lifting, or branching unevenly. Thin uniform crack or crease lines drawn over tape and print without deflecting, widening, lifting anything, or breaking the print are painted: score that tile 60 or higher. Torn flap edges must also cast shadow like tape wrinkles and label edges in the same tile; raised torn board with no shadow fails the shadow audit.
Dark-on-dark warning: painted damage on black or dark material is low contrast and easy to excuse as real. Low contrast is not evidence of real. Judge attachment, shadow, and weave, not visibility.
The reverse also holds: damage whose ends visibly anchor at stitch holes or fray points, that casts a shadow like the raised features around it, and that bends and darkens with folds is real damage. Score it under 35 even when it looks messy. Real packaging damage also scores under 35 when the tape or film is torn or lifted at the damage, the hole shows dark depth with fluting and inner walls, the corner or edge is visibly displaced, and cracks break the print along their length, even when the box looks rough.

Nine-tile scoring bands: 0-14 no meaningful suspicious indicators; 15-34 ordinary wear, genuine damage, or minor anomalies; 35-59 ambiguous evidence; 60-79 multiple indicators of possible AI-generated damage; 80-100 strong evidence of artificially introduced damage. Score each tile independently. Do not count same damage in overlapping tiles as separate evidence. Do not assign high scores simply because damage exists. Scores 60 or higher require identifiable evidence of manipulation. Realistic damage can score low even when visually severe.
Overall damage authenticity: overallScore is likelihood claimed damage was digitally introduced. Prioritize tiles containing actual damage. Do not allow clean tiles or authentic surrounding material to dilute suspicious findings. Do not automatically average all nine tile scores. Consider strength, consistency, and independence of evidence. If evidence is inconclusive, acknowledge uncertainty in summary and keep overallScore in ambiguous range unless concrete audit failures justify higher.
Score each tile 0-100: the probability that tile contains AI-painted damage or AI-altered material. A clean tile scores under 15. Real wear, real damage, dirt, wrinkles, and ordinary photo blur score under 35; damage being present is not evidence it is fake. Score 60 or higher only for concrete painted-on signs you can name, including a failed anchor, shadow, crossing, tape continuity, cavity depth, geometry displacement, or crack displacement audit above. Score 80 or higher only when the signs are unmistakable up close.

For each tile give one short evidence line naming what you actually see, or "clean" if there is nothing to report. For any tile containing damage, the evidence line must state the audit result even when you score it low, for example "threads at the waistband seam anchor at stitch holes and cast shadows" or "threads cross the seam fold straight, ends vanish into flat fabric, no shadow". For any tile containing packaging damage, the evidence line must state the tape and depth result even when you score it low, for example "tape is torn and lifted at the corner tear, hole shows dark fluted depth" or "clear tape bridges the corner hole unbroken, brown interior is flat with no depth". Never mention tile numbers in evidence; name the plain place, like "at the waistband seam" or "on the shoe toe".

Respond with ONLY a JSON object in exactly this shape:
{
  "tiles": [{"tile": 1, "score": <integer 0-100>, "evidence": "<short plain line or clean>"}],
  "overallScore": <integer 0-100, your probability the photo's damage was AI-painted>,
  "summary": "<one plain sentence>"
}
Include all nine tiles, in order.`;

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

const TILE_LABELS = [
  'top-left', 'top-center', 'top-right',
  'middle-left', 'center', 'middle-right',
  'bottom-left', 'bottom-center', 'bottom-right',
];

// Crop the prepared image into a 3x3 grid of overlapping tiles, each
// half the frame wide/tall, resized to 800px wide, JPEG q82. Built
// one at a time so only one libvips pipeline is live at once.
// Returns [{ label, base64, width, height }] as JPEGs, or throws.
async function makeDamageTiles(input, knownWidth, knownHeight) {
  const sharp = loadSharp();
  if (!sharp) throw new Error('sharp is not available');
  const buffer = Buffer.isBuffer(input)
    ? input
    : Buffer.from(String(input || ''), 'base64');
  if (!buffer.length) throw new Error('empty image');

  let W = knownWidth;
  let H = knownHeight;
  if (!W || !H) {
    const meta = await sharp(buffer).metadata();
    W = meta.width;
    H = meta.height;
  }
  if (!W || !H) throw new Error('could not read image dimensions');

  const tileW = Math.min(W, Math.max(1, Math.round(W * 0.5)));
  const tileH = Math.min(H, Math.max(1, Math.round(H * 0.5)));
  const lefts = [0, Math.round((W - tileW) / 2), W - tileW];
  const tops = [0, Math.round((H - tileH) / 2), H - tileH];

  const tiles = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const out = await sharp(buffer)
        .extract({ left: lefts[col], top: tops[row], width: tileW, height: tileH })
        .resize({ width: 800 })
        .jpeg({ quality: 82 })
        .toBuffer({ resolveWithObject: true });
      tiles.push({
        label: TILE_LABELS[row * 3 + col],
        base64: out.data.toString('base64'),
        width: out.info.width,
        height: out.info.height,
      });
    }
  }
  return tiles;
}

function clampScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// Normalize the model reply. Returns null when the shape is unusable
// (wrong pass reply, stub, malformed), so callers treat it as no
// signal rather than as evidence either way.
function normalizeDamageZoom(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tiles)) return null;
  const tiles = [];
  for (const entry of raw.tiles.slice(0, 9)) {
    if (!entry || typeof entry !== 'object') continue;
    const score = clampScore(entry.score);
    if (score === null) continue;
    tiles.push({
      tile: clampScore(entry.tile) || tiles.length + 1,
      score,
      evidence: String(entry.evidence || '').trim().slice(0, 240),
    });
  }
  if (tiles.length < 5) return null;
  const scores = tiles.map((t) => t.score).sort((a, b) => b - a);
  return {
    tiles,
    maxScore: scores[0],
    secondScore: scores[1] || 0,
    strongTiles: tiles.filter((t) => t.score >= 60).length,
    overallScore: clampScore(raw.overallScore),
    summary: String(raw.summary || '').trim().slice(0, 300),
    evidence: tiles
      .filter((t) => t.score >= 60 && t.evidence && t.evidence.toLowerCase() !== 'clean')
      .sort((a, b) => b.score - a.score)
      .map((t) => t.evidence)
      .slice(0, 2),
  };
}

// Deterministic guardrail. Mutates and returns the result object.
// - Two or more strong tiles (60+) plus a strong overall (65+):
//   flag as likely AI-edited, risk at least 72.
// - One very strong tile (80+) alone: move to uncertain review,
//   risk at least 55. Tile-max alone false-flags real photos, so a
//   single tile never carries a flag by itself.
// - Anything weaker changes nothing. The zoom pass never lowers a
//   verdict or risk from the other passes.
function applyDamageZoom(result, zoom) {
  if (!result || !zoom) return result;
  result.damageZoom = {
    maxTileScore: zoom.maxScore,
    strongTiles: zoom.strongTiles,
    overallScore: zoom.overallScore,
  };
  const evidence = zoom.evidence.length
    ? zoom.evidence
    : (zoom.summary ? [zoom.summary] : []);
  const prependEvidence = (lines) => {
    const existing = (Array.isArray(result.evidenceSignals) ? result.evidenceSignals : [])
      .map((e) => String(e || '').trim()).filter(Boolean);
    result.evidenceSignals = [...lines, ...existing].slice(0, 4);
  };

  if (zoom.strongTiles >= 2 && (zoom.overallScore || 0) >= 65) {
    result.riskScore = Math.max(Number(result.riskScore) || 0, 72, zoom.overallScore);
    if (result.verdict === 'likely_real' || result.verdict === 'uncertain') {
      result.verdict = 'likely_ai_edited';
      result.summary = 'Likely AI-edited. Up close, the damage looks painted on rather than physically real.';
      result.recommendedNextStep =
        'Ask the customer for another photo of the item and packaging before deciding.';
    }
    prependEvidence(evidence.map((e) =>
      'Close-up scan: ' + e.replace(/\.*$/, '') + '.'));
    return result;
  }

  if (zoom.maxScore >= 80 && result.verdict === 'likely_real') {
    result.verdict = 'uncertain';
    result.riskScore = Math.max(Number(result.riskScore) || 0, 55);
    result.summary = 'Uncertain. The full photo looks real, but one area of damage looks painted on up close and needs a closer look.';
    result.recommendedNextStep =
      'Ask the customer for another clear photo of the damaged area before deciding.';
    prependEvidence(evidence.map((e) =>
      'Close-up scan: ' + e.replace(/\.*$/, '') + '.'));
  }
  return result;
}

module.exports = {
  DAMAGE_ZOOM_PROMPT,
  TILE_LABELS,
  makeDamageTiles,
  normalizeDamageZoom,
  applyDamageZoom,
};
