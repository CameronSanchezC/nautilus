// Category / material / defect routing + benchmark taxonomy.
//
// Wang mode: the prompt is policy, measurement is the product.
// Every scan is routed to one taxonomy cell so benchmark errors
// bucket by category, material, and defect instead of anecdotes.
// Routing is deterministic from claim text (cheap, no extra model
// call); the model confirms or corrects it in structured fields.
// Modules are compact: a routed prompt carries only the audits for
// its defect/material, not every category paragraph.

const CATEGORIES = [
  'apparel', 'footwear', 'bags', 'packaging', 'food_beverage',
  'beauty_personal_care', 'home', 'electronics', 'pet',
  'baby_kids', 'jewelry_accessories', 'other',
];
const MATERIALS = [
  'fabric', 'leather', 'coated_tarp', 'paper_cardboard', 'plastic',
  'glass', 'metal', 'ceramic', 'liquid_powder', 'foam_rubber',
  'wood', 'mixed', 'unknown',
];
const DEFECTS = [
  'stain_spill', 'tear_hole', 'loose_stitching', 'crack_break',
  'dent_scratch', 'label_damage', 'seal_damage', 'missing_part',
  'discoloration', 'leak', 'other', 'none',
];
// Benchmark error buckets: why a scan missed, for the fix queue.
const ERROR_BUCKETS = [
  'correct', 'edited_missed', 'edited_uncertain',
  'genuine_flagged', 'genuine_uncertain', 'clean_uncertain',
  'clean_flagged', 'claim_mismatch', 'text_false_alarm',
  'localization_wrong', 'provenance_only_catch',
];

const RULES = [
  // [pattern, category, material, defect, modules]
  [/stain|spill|wet mark|liquid|coffee|wine|oil|ink|bleach/i,
    null, null, 'stain_spill', ['stain']],
  [/tear|torn|rip|hole|fray/i, null, null, 'tear_hole', ['tear']],
  [/stitch|seam|thread|hem|neckline|collar|cuff/i,
    'apparel', 'fabric', 'loose_stitching', ['stitching', 'neckline']],
  [/crack|broken|shatter|chip/i, null, null, 'crack_break', ['crack']],
  [/dent|scratch|scuff|bent/i, null, null, 'dent_scratch', ['crack']],
  [/label|sticker|seal|tag/i, null, 'paper_cardboard',
    'label_damage', ['label']],
  [/box|package|packaging|tape|carton|mailer/i,
    'packaging', 'paper_cardboard', null, ['packaging']],
  [/leak|leaking/i, null, null, 'leak', ['stain', 'crack']],
  [/missing|fell off|detached/i, null, null, 'missing_part', []],
  [/faded|discolor|yellow/i, null, null, 'discoloration', ['stain']],
  [/shirt|shorts|pants|dress|hoodie|jacket|garment|clothing/i,
    'apparel', 'fabric', null, []],
  [/shoe|sneaker|boot|sandal/i, 'footwear', null, null, []],
  [/bag|backpack|purse|tote|wallet/i, 'bags', null, null, []],
  [/bottle|can|jar|drink|protein|supplement|food|snack/i,
    'food_beverage', null, null, []],
  [/cream|serum|shampoo|cosmetic|makeup|lotion/i,
    'beauty_personal_care', null, null, []],
  [/phone|screen|laptop|charger|electronic|device/i,
    'electronics', null, null, ['crack']],
  [/leather/i, null, 'leather', null, []],
  [/glass/i, null, 'glass', null, ['crack']],
  [/metal|aluminum|steel/i, null, 'metal', null, ['crack']],
  [/ceramic|plate|cup|mug|porcelain/i, 'home', 'ceramic', null, ['crack']],
  [/plastic/i, null, 'plastic', null, []],
  [/tarp|vinyl|coated/i, null, 'coated_tarp', null, ['tear']],
  [/powder/i, null, 'liquid_powder', 'stain_spill', ['stain']],
];

// Deterministic claim routing. First match wins per field; modules
// union in rule order, capped so prompts stay compact.
function routeClaim(claim) {
  const text = String(claim || '');
  const route = {
    category: 'other', material: 'unknown', defectType: 'other',
    modules: [],
  };
  let categorySet = false; let materialSet = false; let defectSet = false;
  for (const [pattern, category, material, defect, modules] of RULES) {
    if (!pattern.test(text)) continue;
    if (category && !categorySet) {
      route.category = category; categorySet = true;
    }
    if (material && !materialSet) {
      route.material = material; materialSet = true;
    }
    if (defect && !defectSet) {
      route.defectType = defect; defectSet = true;
    }
    for (const m of modules) {
      if (!route.modules.includes(m) && route.modules.length < 3) {
        route.modules.push(m);
      }
    }
  }
  if (!route.modules.length) route.modules = ['generic'];
  return route;
}

// Model structured routing, validated against the taxonomy;
// anything invalid falls back to the deterministic claim route.
function normalizeRouting(value, fallback) {
  const fb = fallback || routeClaim('');
  const v = value && typeof value === 'object' ? value : {};
  const pick = (list, raw, def) => {
    const s = String(raw || '').trim().toLowerCase();
    return list.includes(s) ? s : def;
  };
  return {
    category: pick(CATEGORIES, v.category, fb.category),
    material: pick(MATERIALS, v.material, fb.material),
    defectType: pick(DEFECTS, v.defectType, fb.defectType),
    modules: Array.isArray(fb.modules) ? fb.modules.slice(0, 3) : [],
  };
}

function taxonomyKey(routing) {
  const r = normalizeRouting(routing, routing);
  return r.category + '/' + r.material + '/' + r.defectType;
}

// Benchmark outcome -> error bucket. truth: real_clean,
// real_damaged, ai_edited, ai_generated.
function classifyBenchmarkOutcome(truth, result) {
  const verdict = result && result.verdict;
  const flagged = verdict === 'likely_ai_edited' ||
    verdict === 'likely_ai_generated';
  if (truth === 'ai_edited' || truth === 'ai_generated') {
    if (flagged) {
      return result && result.provenanceOnly
        ? 'provenance_only_catch' : 'correct';
    }
    return verdict === 'uncertain' ? 'edited_uncertain' : 'edited_missed';
  }
  if (truth === 'real_clean') {
    if (flagged) return 'clean_flagged';
    return verdict === 'uncertain' ? 'clean_uncertain' : 'correct';
  }
  if (flagged) return 'genuine_flagged';
  return verdict === 'uncertain' ? 'genuine_uncertain' : 'correct';
}

module.exports = {
  CATEGORIES, MATERIALS, DEFECTS, ERROR_BUCKETS,
  routeClaim, normalizeRouting, taxonomyKey,
  classifyBenchmarkOutcome,
};
