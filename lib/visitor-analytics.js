'use strict';

// Privacy-friendly first-party landing analytics.
//
// A pageview is counted in aggregate. For daily uniques, the server
// derives an HMAC from the day, network address, and browser string,
// then stores only that one-way hash for the current and previous
// UTC day. The raw address and browser string are never stored, no
// cookie or client identifier is set, and the hash changes every
// day so visitors cannot be followed across days. Daily aggregate
// counts remain after the hashes are pruned. Country, state/region,
// city, and referrer domain are kept only as separate daily aggregate
// totals (never combined into a per-visitor profile, and never with
// an IP address, full referrer URL, path, or query string).

const crypto = require('crypto');

const BOT_RE = /(?:bot|crawler|spider|slurp|bingpreview|facebookexternalhit|meta-externalagent|headless|lighthouse|pagespeed|pingdom|uptimerobot|statuscake|python-requests|curl\/|wget\/|go-http-client|node-fetch|axios\/|okhttp|postmanruntime|insomnia|scrapy|semrush|ahrefs|mj12|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot|amazonbot|applebot|duckduckbot|baiduspider|yandexbot)/i;

function dayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function shiftDay(key, days) {
  const d = new Date(key + 'T00:00:00.000Z');
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isBotUserAgent(userAgent) {
  const ua = String(userAgent || '').trim();
  // Browsers send a user agent. Empty and known automation strings
  // are not visitors.
  return !ua || BOT_RE.test(ua);
}

function shouldRecordLanding({ method, pathname, headers = {} } = {}) {
  if (method !== 'GET') return false;
  if (!['/', '/index.html'].includes(pathname)) return false;
  const purpose = String(headers['sec-purpose'] || headers.purpose || '')
    .toLowerCase();
  if (purpose.includes('prefetch') || purpose.includes('prerender')) {
    return false;
  }
  if (String(headers['x-purpose'] || '').toLowerCase().includes('preview')) {
    return false;
  }
  if (String(headers.dnt || '') === '1' ||
      String(headers['sec-gpc'] || '') === '1') return false;
  return !isBotUserAgent(headers['user-agent']);
}

function analyticsSecret(env = process.env) {
  return String(env.VISITOR_ANALYTICS_SECRET ||
    env.INTEGRATION_SECRET_KEY || env.SESSION_SECRET || '').trim();
}

function visitorHash({ secret, day, ip, userAgent }) {
  if (!secret || !day || !ip) return null;
  return crypto.createHmac('sha256', String(secret))
    .update('nautilus-visitor-v1\0' + day + '\0' + String(ip) + '\0' +
      String(userAgent || '').slice(0, 512))
    .digest('hex');
}

const UNKNOWN = 'unknown';
const DIRECT = 'direct';

function cleanCountry(value) {
  const code = String(value || '').trim().toUpperCase();
  // XX = no data, T1 = Tor in Cloudflare's scheme; both are unknown.
  if (!/^[A-Z]{2}$/.test(code) || code === 'XX' || code === 'T1') {
    return UNKNOWN;
  }
  return code;
}

function countryFromHeaders(headers = {}) {
  for (const name of ['cf-ipcountry', 'x-vercel-ip-country',
    'cloudfront-viewer-country', 'x-amz-cf-ipcountry',
    'x-country-code']) {
    if (headers[name]) return cleanCountry(headers[name]);
  }
  return UNKNOWN;
}

// State/region and city arrive only when the hosting edge supplies
// them (for example Cloudflare visitor-location headers). Values are
// short place names or codes; anything else is unknown, so a crafted
// header cannot stash arbitrary text in the aggregates.
function cleanGeoName(value) {
  let text = String(value || '').trim();
  try { text = decodeURIComponent(text); } catch { /* keep raw */ }
  text = text.replace(/\s+/g, ' ').trim().slice(0, 64);
  if (!text || !/^[\p{L}\p{M}\p{N} .'-]+$/u.test(text)) return UNKNOWN;
  return text;
}

function regionFromHeaders(headers = {}) {
  for (const name of ['cf-region-code', 'cf-region',
    'x-vercel-ip-country-region', 'cloudfront-viewer-country-region-name',
    'cloudfront-viewer-country-region', 'x-region-code', 'x-region']) {
    if (headers[name]) return cleanGeoName(headers[name]);
  }
  return UNKNOWN;
}

function cityFromHeaders(headers = {}) {
  for (const name of ['cf-ipcity', 'x-vercel-ip-city',
    'cloudfront-viewer-city', 'x-city']) {
    if (headers[name]) return cleanGeoName(headers[name]);
  }
  return UNKNOWN;
}

// Only the referrer's domain is ever kept: scheme, path, query, and
// fragment are discarded here and never reach storage. Missing,
// invalid, internal, localhost, and IP-literal referrers all count
// as direct, so no IP address can be stored through this field.
function cleanReferrerDomain(value, host) {
  let hostname = '';
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol)) return DIRECT;
    hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return DIRECT;
  }
  if (hostname.startsWith('www.')) hostname = hostname.slice(4);
  const ownHost = String(host || '').toLowerCase().split(':')[0]
    .replace(/^www\./, '');
  if (!hostname || hostname === 'localhost' ||
      hostname === ownHost ||
      hostname === 'nautiluscx.com' ||
      hostname.endsWith('.nautiluscx.com') ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ||
      hostname.includes(':') ||
      hostname.length > 253 ||
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
        .test(hostname)) {
    return DIRECT;
  }
  return hostname;
}

function referrerDomainFromHeaders(headers = {}) {
  return cleanReferrerDomain(headers.referer || headers.referrer,
    headers.host);
}

const DIMENSIONS = ['country', 'region', 'city', 'referrer'];

function cleanDimensionValue(dimension, value) {
  if (dimension === 'country') return cleanCountry(value);
  if (dimension === 'region' || dimension === 'city') {
    return cleanGeoName(value);
  }
  if (dimension === 'referrer') {
    // Stored values are already domains; re-validate as one so a
    // full URL can never be written through this path either.
    const domain = String(value || '').trim().toLowerCase();
    if (domain === DIRECT) return DIRECT;
    if (!/^[a-z0-9.-]+$/.test(domain)) return DIRECT;
    return cleanReferrerDomain('https://' + domain + '/');
  }
  return null;
}

function cleanDayRow(row) {
  if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(String(row.day || row.date || ''))) {
    return null;
  }
  return {
    date: String(row.day || row.date),
    pageviews: Math.max(0, Number(row.pageviews) || 0),
    uniqueVisitors: Math.max(0,
      Number(row.uniqueVisitors ?? row.unique_visitors) || 0),
  };
}

function summarizeVisitorDays(rows, today = dayKey()) {
  const byDay = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const clean = cleanDayRow(row);
    if (clean) byDay.set(clean.date, clean);
  }
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const date = shiftDay(today, -i);
    days.push(byDay.get(date) || { date, pageviews: 0, uniqueVisitors: 0 });
  }
  const sum = (list) => list.reduce((out, row) => ({
    pageviews: out.pageviews + row.pageviews,
    // Daily hashes rotate, so multi-day uniques are the sum of each
    // day's unique visitors (visitor-days), not cross-day tracking.
    uniqueVisitors: out.uniqueVisitors + row.uniqueVisitors,
  }), { pageviews: 0, uniqueVisitors: 0 });
  return {
    today: sum(days.slice(-1)),
    last7Days: sum(days.slice(-7)),
    last30Days: sum(days),
    days,
    timezone: 'UTC',
    uniqueBasis: 'daily',
  };
}

// Aggregate dimension rows into top lists per period. Each dimension
// is summarized on its own; rows are never cross-tabulated, so the
// result cannot describe an individual visitor.
function summarizeVisitorDimensions(rows, today = dayKey(), limit = 10) {
  const clean = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const date = String(row.day || row.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!DIMENSIONS.includes(row.dimension)) continue;
    const value = cleanDimensionValue(row.dimension, row.value);
    if (!value) continue;
    clean.push({
      date,
      dimension: row.dimension,
      value,
      pageviews: Math.max(0, Number(row.pageviews) || 0),
      uniqueVisitors: Math.max(0,
        Number(row.uniqueVisitors ?? row.unique_visitors) || 0),
    });
  }
  const topFor = (fromDate) => {
    const out = { countries: [], regions: [], cities: [], referrers: [] };
    const keys = { country: 'countries', region: 'regions',
      city: 'cities', referrer: 'referrers' };
    for (const dimension of DIMENSIONS) {
      const byValue = new Map();
      for (const row of clean) {
        if (row.dimension !== dimension || row.date < fromDate ||
            row.date > today) continue;
        const entry = byValue.get(row.value) ||
          { value: row.value, pageviews: 0, uniqueVisitors: 0 };
        entry.pageviews += row.pageviews;
        entry.uniqueVisitors += row.uniqueVisitors;
        byValue.set(row.value, entry);
      }
      out[keys[dimension]] = [...byValue.values()]
        .sort((a, b) => b.uniqueVisitors - a.uniqueVisitors ||
          b.pageviews - a.pageviews || a.value.localeCompare(b.value))
        .slice(0, limit);
    }
    return out;
  };
  return {
    today: topFor(today),
    last7Days: topFor(shiftDay(today, -6)),
    last30Days: topFor(shiftDay(today, -29)),
  };
}

module.exports = {
  dayKey,
  shiftDay,
  isBotUserAgent,
  shouldRecordLanding,
  analyticsSecret,
  visitorHash,
  summarizeVisitorDays,
  cleanCountry,
  countryFromHeaders,
  cleanGeoName,
  regionFromHeaders,
  cityFromHeaders,
  cleanReferrerDomain,
  referrerDomainFromHeaders,
  cleanDimensionValue,
  summarizeVisitorDimensions,
  DIMENSIONS,
};
