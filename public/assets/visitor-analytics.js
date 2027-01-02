'use strict';

// Privacy-friendly first-party landing analytics.
//
// A pageview is counted in aggregate. For daily uniques, the server
// derives an HMAC from the day, network address, and browser string,
// then stores only that one-way hash for the current and previous
// UTC day. The raw address and browser string are never stored, no
// cookie or client identifier is set, and the hash changes every
// day so visitors cannot be followed across days. Daily aggregate
// counts remain after the hashes are pruned.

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

module.exports = {
  dayKey,
  shiftDay,
  isBotUserAgent,
  shouldRecordLanding,
  analyticsSecret,
  visitorHash,
  summarizeVisitorDays,
};
