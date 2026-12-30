// Server-side image fetching for the public API, with SSRF guards.
//
// Only https URLs are fetched. The hostname is resolved first and every
// returned address must be a public IP; the connection is then pinned to a
// validated address (Host header + TLS SNI keep the original hostname), so
// DNS rebinding between the check and the connect cannot redirect us to an
// internal address. Redirects are followed manually (max 3) and every hop
// goes through the same validation. Size, time, and content-type are capped.
//
// The allowPrivate/allowHttp options exist ONLY so tests can fetch from a
// local test server; production callers must not pass them.
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10 * 1000;
const MAX_REDIRECTS = 3;
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function fetchError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

// True for loopback / private / link-local / CGNAT / reserved / multicast
// addresses, anything that is not a routable public unicast address.
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true; // this-host, private, loopback
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    if (a === 169 && b === 254) return true; // link-local (cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 0) return true; // 192.0.0/24 + TEST-NET-1 192.0.2/24
    if (a === 192 && b === 88) return true; // 6to4 relay anycast (deprecated)
    if (a === 192 && b === 168) return true; // private
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51) return true; // TEST-NET-2
    if (a === 203 && b === 0) return true; // TEST-NET-3 203.0.113/24
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true; // unspecified, loopback
    // IPv4-mapped / compatible forms: judge by the embedded IPv4 address.
    const mapped = lower.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    const first = parseInt(lower.split(':')[0] || '0', 16);
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (lower.startsWith('2001:db8')) return true; // documentation
    if (lower.startsWith('64:ff9b')) return true; // NAT64 well-known prefix
    return false;
  }
  return true; // not an IP at all: treat as unsafe
}

async function resolvePublicAddresses(hostname, allowPrivate) {
  let records;
  if (net.isIP(hostname)) {
    records = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    try {
      records = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw fetchError(400, 'image_url_unresolvable',
        'Could not resolve the image URL host. Check the URL and try again.');
    }
  }
  if (!records.length) {
    throw fetchError(400, 'image_url_unresolvable',
      'Could not resolve the image URL host. Check the URL and try again.');
  }
  if (!allowPrivate && records.some((r) => isPrivateIp(r.address))) {
    throw fetchError(400, 'image_url_blocked',
      'That image URL points to a non-public address and cannot be fetched.');
  }
  return records;
}

// One HTTP(S) GET pinned to a validated IP. Resolves { status, headers, body }
// with body capped at maxBytes (rejects 413 past the cap).
function pinnedGet(url, address, { timeoutMs, maxBytes, headers }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const hostHeader = url.port ? url.hostname + ':' + url.port : url.hostname;
    const req = lib.request({
      host: address,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        Host: hostHeader,
        Accept: 'image/jpeg,image/png,image/webp,image/gif',
        'User-Agent': 'Nautilus/1.0 (+https://nautilus-quqo.onrender.com)',
        ...(headers || {}),
      },
      // TLS: validate the certificate against the original hostname even
      // though we connected to a pinned IP.
      ...(isHttps && !net.isIP(url.hostname) ? { servername: url.hostname } : {}),
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy();
          reject(fetchError(413, 'image_too_large', 'Image is too large. Keep it under about 8MB.'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => {
      req.destroy();
      reject(fetchError(502, 'image_fetch_timeout', 'Fetching the image timed out. Try again or send imageBase64 instead.'));
    });
    req.on('error', (err) => {
      if (err.status) return reject(err);
      reject(fetchError(502, 'image_fetch_failed', 'Could not fetch the image URL. Check it is publicly reachable.'));
    });
    req.end();
  });
}

// Fetch an image URL -> { imageBase64, mimeType }. Throws {status, code}.
async function fetchImageUrl(rawUrl, options = {}) {
  const allowPrivate = Boolean(options.allowPrivate);
  const allowHttp = Boolean(options.allowHttp);
  const timeoutMs = options.timeoutMs || FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes || MAX_IMAGE_BYTES;
  // Extra headers (e.g. Gorgias Basic auth for its own attachment hosts).
  // Dropped when a redirect leaves the original host, so credentials
  // never follow a redirect to a third party.
  let extraHeaders = options.headers || null;
  const deadline = Date.now() + timeoutMs;

  let current = String(rawUrl || '').trim();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let url;
    try { url = new URL(current); } catch {
      throw fetchError(400, 'invalid_image_url', 'imageUrl must be a valid https URL.');
    }
    if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
      throw fetchError(400, 'image_url_blocked', 'imageUrl must use https.');
    }
    if (url.username || url.password) {
      throw fetchError(400, 'invalid_image_url', 'imageUrl must not contain credentials.');
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const records = await resolvePublicAddresses(hostname, allowPrivate);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw fetchError(502, 'image_fetch_timeout', 'Fetching the image timed out. Try again or send imageBase64 instead.');
    }
    const res = await pinnedGet(url, records[0].address, { timeoutMs: remaining, maxBytes, headers: extraHeaders });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      if (hop === MAX_REDIRECTS) {
        throw fetchError(502, 'image_fetch_failed', 'The image URL redirected too many times.');
      }
      const next = new URL(res.headers.location, url);
      if (next.hostname !== url.hostname) extraHeaders = null;
      current = next.toString();
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw fetchError(502, 'image_fetch_failed',
        'Fetching the image URL returned HTTP ' + res.status + '. Check it is publicly reachable.');
    }
    let mimeType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIME.includes(mimeType)) mimeType = sniffImageMime(res.body) || mimeType;
    if (!ALLOWED_MIME.includes(mimeType)) {
      throw fetchError(400, 'invalid_image_type',
        'The URL did not return a JPEG, PNG, WebP, or GIF image' +
        (mimeType ? ' (got ' + mimeType + ').' : '.'));
    }
    if (!res.body.length) {
      throw fetchError(400, 'invalid_image', 'The image URL returned an empty file.');
    }
    return { imageBase64: res.body.toString('base64'), mimeType, bytes: res.body.length };
  }
  throw fetchError(502, 'image_fetch_failed', 'Could not fetch the image URL.');
}

// Magic-byte sniff for attachment downloads served as octet-stream.
function sniffImageMime(body) {
  if (!body || body.length < 12) return null;
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (body.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (body.subarray(0, 4).toString('ascii') === 'RIFF' &&
      body.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

module.exports = { fetchImageUrl, isPrivateIp, sniffImageMime, ALLOWED_MIME, MAX_IMAGE_BYTES };
