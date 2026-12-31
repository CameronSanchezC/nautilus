// Google Cloud Vision Web Detection for photo source.
//
// This is the web-copy check: it asks Google whether the submitted
// photo, or a resized/cropped copy of it, already appears on public
// web pages. It is deliberately separate from the AI verdict. A full
// or partial match is evidence to review and a reason to ask for a
// fresh photo, not proof of fraud. No match proves nothing either:
// private, new, and unindexed photos are invisible to web search.
//
// Privacy and cost rules:
// - The original file is never sent. A rotated, downscaled JPEG copy
//   with metadata stripped is sent instead, so EXIF/GPS/camera data
//   does not leave Nautilus for this check.
// - The API key travels in the x-goog-api-key header, never in a URL.
// - Results are cached in memory by image hash for 24 hours, so a
//   recheck of the same photo does not bill Google twice. Only the
//   sanitized match summary is cached, never the photo.
// - Every failure is best effort: unconfigured, disabled, timed out,
//   rate limited, or malformed upstream data returns an "unavailable"
//   result and never fails the customer's check.
const crypto = require('crypto');

const DEFAULT_API_BASE = 'https://vision.googleapis.com';
const MAX_RESULTS = 20;
const MAX_MATCHES = 5;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 500;
// Keep the JSON request comfortably below Google's 10MB limit. Base64
// grows bytes by about a third, so 6MB of JPEG is about 8MB encoded.
const MAX_PREPARED_BYTES = 6 * 1024 * 1024;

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

const cache = new Map(); // sha256 -> { expiresAt, result }
const inFlight = new Map(); // sha256 -> Promise<result>
let cooldownUntil = 0;

function clearGoogleVisionCache() {
  cache.clear();
  inFlight.clear();
  cooldownUntil = 0;
}

function envFlag(value) {
  return !/^(0|false|no|off)$/i.test(String(value == null ? '' : value).trim());
}

function googleVisionConfig(env = process.env) {
  const apiKey = String(env.GOOGLE_CLOUD_VISION_API_KEY || '').trim();
  const enabled = envFlag(env.GOOGLE_CLOUD_VISION_ENABLED);
  // The base override exists for tests and proxies. Outside tests the
  // endpoint is fixed so a stray env value cannot redirect the key or
  // customer photos to another host.
  const apiBase = env.NODE_ENV === 'test' && env.GOOGLE_CLOUD_VISION_API_BASE
    ? String(env.GOOGLE_CLOUD_VISION_API_BASE).replace(/\/$/, '')
    : DEFAULT_API_BASE;
  const timeoutRaw = Number.parseInt(env.GOOGLE_CLOUD_VISION_TIMEOUT_MS, 10);
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(30000, Math.max(1000, timeoutRaw))
    : 10000;
  return { apiKey, enabled, apiBase, timeoutMs };
}

function googleVisionConfigured(env = process.env) {
  const config = googleVisionConfig(env);
  if (!config.enabled || !config.apiKey) return false;
  // Tests must point at a mock. This keeps a developer or CI machine
  // with a real key in its environment from billing Google or sending
  // fixture photos out during the suite.
  if (env.NODE_ENV === 'test' && !env.GOOGLE_CLOUD_VISION_API_BASE) {
    return false;
  }
  return true;
}

function unavailable(configured, status, reason) {
  return {
    provider: 'google_cloud_vision',
    configured: Boolean(configured),
    checked: false,
    status,
    reason,
    match: 'none',
    fullMatchCount: 0,
    partialMatchCount: 0,
    pageMatchCount: 0,
    visuallySimilarCount: 0,
    matches: [],
    cached: false,
  };
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

// Only public http(s) evidence links survive. Credentials and
// fragments are dropped; query strings stay because they are often
// part of the page identity.
function cleanUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const domain = url.hostname.toLowerCase().replace(/^www\./, '');
    if (!domain || domain === 'nautiluscx.com' ||
        domain.endsWith('.nautiluscx.com')) return null;
    url.username = '';
    url.password = '';
    url.hash = '';
    const text = url.toString();
    if (text.length > 1000) return null;
    return { url: text, domain };
  } catch {
    return null;
  }
}

function imageMatches(list, type) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const cleaned = cleanUrl(item && item.url);
    if (cleaned) out.push({ type, url: cleaned.url, domain: cleaned.domain });
  }
  return out;
}

// Reduce Google's WebDetection object to the evidence Nautilus uses.
// Full matches are resized copies. Partial matches share key-point
// features and may be crops. Pages can carry either kind. Visually
// similar images are counted for transparency only: similar is not a
// copy and never raises risk.
function normalizeGoogleWebDetection(webDetection) {
  const web = webDetection && typeof webDetection === 'object'
    ? webDetection : {};
  const fullImages = imageMatches(web.fullMatchingImages, 'full');
  const partialImages = imageMatches(web.partialMatchingImages, 'partial');
  const pages = [];
  const pageFull = [];
  const pagePartial = [];
  for (const page of Array.isArray(web.pagesWithMatchingImages)
    ? web.pagesWithMatchingImages : []) {
    const cleaned = cleanUrl(page && page.url);
    if (!cleaned) continue;
    const nestedFull = imageMatches(page.fullMatchingImages, 'full');
    const nestedPartial = imageMatches(page.partialMatchingImages, 'partial');
    pageFull.push(...nestedFull);
    pagePartial.push(...nestedPartial);
    pages.push({
      type: nestedFull.length ? 'full'
        : nestedPartial.length ? 'partial' : 'page',
      url: cleaned.url,
      domain: cleaned.domain,
      title: cleanTitle(page.pageTitle) || null,
    });
  }

  const allFull = [...fullImages, ...pageFull];
  const allPartial = [...partialImages, ...pagePartial];
  const uniqueCount = (items) => new Set(items.map((m) => m.url)).size;
  const fullMatchCount = uniqueCount(allFull);
  const partialMatchCount = uniqueCount(allPartial);
  const pageMatchCount = uniqueCount(pages);
  const visuallySimilarCount = imageMatches(
    web.visuallySimilarImages, 'similar').length;

  // Evidence links, strongest first. A page is usually more useful to
  // a reviewer than a raw image URL, so full-match pages lead.
  const ordered = [
    ...pages.filter((m) => m.type === 'full'),
    ...fullImages,
    ...pages.filter((m) => m.type === 'partial'),
    ...partialImages,
    ...pages.filter((m) => m.type === 'page'),
  ];
  const seen = new Set();
  const matches = [];
  for (const match of ordered) {
    const key = match.type + '\0' + match.url;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(match);
    if (matches.length >= MAX_MATCHES) break;
  }

  const match = fullMatchCount ? 'full'
    : partialMatchCount ? 'partial'
      : pageMatchCount ? 'page' : 'none';
  return {
    provider: 'google_cloud_vision',
    configured: true,
    checked: true,
    status: match === 'full' ? 'full_match'
      : match === 'partial' ? 'partial_match'
        : match === 'page' ? 'page_match' : 'no_match',
    reason: null,
    match,
    fullMatchCount,
    partialMatchCount,
    pageMatchCount,
    visuallySimilarCount,
    matches,
    cached: false,
  };
}

async function prepareForVision(buffer) {
  const sharp = loadSharp();
  if (!sharp || !buffer || !buffer.length) return null;
  const attempts = [
    { size: 2048, quality: 88 },
    { size: 1600, quality: 82 },
    { size: 1280, quality: 78 },
  ];
  for (const attempt of attempts) {
    const prepared = await sharp(buffer)
      .rotate()
      .resize(attempt.size, attempt.size, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: attempt.quality, mozjpeg: true })
      .toBuffer();
    if (prepared.length <= MAX_PREPARED_BYTES) return prepared;
  }
  return null;
}

function cacheGet(hash) {
  const entry = cache.get(hash);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(hash);
    return null;
  }
  cache.delete(hash);
  cache.set(hash, entry);
  return { ...JSON.parse(JSON.stringify(entry.result)), cached: true };
}

function cacheSet(hash, result) {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  cache.delete(hash);
  while (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(hash, {
    expiresAt: now + CACHE_TTL_MS,
    result: JSON.parse(JSON.stringify({ ...result, cached: false })),
  });
}

function retryAfterMs(response, bodyText) {
  const header = response && response.headers &&
    typeof response.headers.get === 'function'
    ? response.headers.get('retry-after') : null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const when = Date.parse(header || '');
  if (Number.isFinite(when)) return Math.max(1000, when - Date.now());
  const match = String(bodyText || '')
    .match(/try again after\s+([\d.]+)\s*seconds?/i);
  if (match) return Number(match[1]) * 1000;
  return 60000;
}

// Never throws. options.fetchImpl / apiKey / apiBase / timeoutMs are
// injectable for tests; production reads the environment.
async function checkGoogleWebDetection(buffer, options = {}) {
  const env = options.env || process.env;
  const config = googleVisionConfig(env);
  const apiKey = String(options.apiKey || config.apiKey || '').trim();
  const enabled = options.enabled == null ? config.enabled : options.enabled;
  if (!enabled) return unavailable(Boolean(apiKey), 'disabled', 'disabled');
  if (!apiKey) return unavailable(false, 'not_configured', 'missing_api_key');
  if (!options.fetchImpl && !googleVisionConfigured(env)) {
    return unavailable(false, 'not_configured', 'missing_api_key');
  }
  if (!buffer || !buffer.length) {
    return unavailable(true, 'unavailable', 'invalid_image');
  }
  if (Date.now() < cooldownUntil) {
    return unavailable(true, 'unavailable', 'rate_limited');
  }

  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const cached = cacheGet(hash);
  if (cached) return cached;
  if (inFlight.has(hash)) {
    const shared = await inFlight.get(hash);
    return { ...JSON.parse(JSON.stringify(shared)), cached: true };
  }

  const run = (async () => {
    let prepared;
    try {
      prepared = await prepareForVision(buffer);
    } catch {
      return unavailable(true, 'unavailable', 'invalid_image');
    }
    if (!prepared) return unavailable(true, 'unavailable', 'invalid_image');

    const fetchImpl = options.fetchImpl || fetch;
    const apiBase = String(options.apiBase || config.apiBase)
      .replace(/\/$/, '');
    const timeoutMs = options.timeoutMs || config.timeoutMs;
    let response;
    try {
      response = await fetchImpl(apiBase + '/v1/images:annotate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          requests: [{
            image: { content: prepared.toString('base64') },
            features: [{ type: 'WEB_DETECTION', maxResults: MAX_RESULTS }],
          }],
        }),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' ||
        err.name === 'AbortError');
      return unavailable(true, 'unavailable',
        timedOut ? 'timeout' : 'upstream_error');
    }

    if (!response || !response.ok) {
      const detail = response && typeof response.text === 'function'
        ? await response.text().catch(() => '') : '';
      if (response && response.status === 429) {
        const wait = Math.min(Math.max(retryAfterMs(response, detail), 1000),
          3600000);
        cooldownUntil = Date.now() + wait;
        return unavailable(true, 'unavailable', 'rate_limited');
      }
      // Status only in logs. The body can echo request details and the
      // key must never reach a log line.
      console.error('[nautilus] Google Vision web detection returned ' +
        (response ? response.status : 'no response'));
      return unavailable(true, 'unavailable', 'upstream_error');
    }

    const data = await response.json().catch(() => null);
    const first = data && Array.isArray(data.responses)
      ? data.responses[0] : null;
    if (!first || typeof first !== 'object') {
      return unavailable(true, 'unavailable', 'malformed_response');
    }
    if (first.error && !first.webDetection) {
      console.error('[nautilus] Google Vision web detection error ' +
        String(first.error.status || first.error.code || 'unknown'));
      return unavailable(true, 'unavailable', 'upstream_error');
    }
    if (!first.webDetection || typeof first.webDetection !== 'object') {
      return unavailable(true, 'unavailable', 'malformed_response');
    }
    const result = normalizeGoogleWebDetection(first.webDetection);
    cacheSet(hash, result);
    return result;
  })();

  inFlight.set(hash, run);
  try {
    return await run;
  } finally {
    inFlight.delete(hash);
  }
}

module.exports = {
  checkGoogleWebDetection,
  clearGoogleVisionCache,
  googleVisionConfig,
  googleVisionConfigured,
  normalizeGoogleWebDetection,
  prepareForVision,
};
