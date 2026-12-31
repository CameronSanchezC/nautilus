// Nautilus auth helpers: scrypt password hashing + opaque session tokens.
//
// Magic-link login can be added later once an email provider is wired up:
// issue a single-use token the same way sessions are issued here, email the
// link, and exchange it for a session on click.
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = 'nautilus_session';
const CHALLENGE_COOKIE = 'nautilus_2fa';
const CHALLENGE_MINUTES = 10;
const SESSION_DAYS = 30;
// Sliding session, like Shopify: activity in the second half of the
// window renews it back to a full 30 days, so active users stay signed
// in and only 30 days of inactivity logs them out.
const SESSION_RENEW_WHEN_DAYS_LEFT = 15;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return 'scrypt$' + salt.toString('base64') + '$' + key.toString('base64');
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, saltB64, keyB64] = String(stored || '').split('$');
    if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
    const expected = Buffer.from(keyB64, 'base64');
    const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// A real scrypt hash of a throwaway password, so login attempts for unknown
// emails take the same time as wrong-password attempts.
let dummyHashPromise = null;
function dummyHash() {
  if (!dummyHashPromise) dummyHashPromise = hashPassword(crypto.randomBytes(24).toString('hex'));
  return dummyHashPromise;
}

function newSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function sessionExpiry() {
  return new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (name) out[name] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isHttps(req) {
  return req.socket.encrypted ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function sessionCookie(req, token) {
  const parts = [
    SESSION_COOKIE + '=' + encodeURIComponent(token),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + SESSION_DAYS * 24 * 60 * 60,
    // Expires alongside Max-Age: some Safari versions honor one over
    // the other, and both must say the same 30 days.
    'Expires=' + sessionExpiry().toUTCString(),
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

// Short-lived cookie holding the pending 2FA login challenge token.
// The token itself is hashed at rest in the store, like sessions.
function challengeCookie(req, token) {
  const parts = [
    CHALLENGE_COOKIE + '=' + encodeURIComponent(token),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + CHALLENGE_MINUTES * 60,
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function clearChallengeCookie(req) {
  const parts = [CHALLENGE_COOKIE + '=', 'Path=/', 'HttpOnly',
    'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie(req) {
  const parts = [SESSION_COOKIE + '=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

module.exports = {
  SESSION_COOKIE,
  CHALLENGE_COOKIE,
  CHALLENGE_MINUTES,
  SESSION_DAYS,
  SESSION_RENEW_WHEN_DAYS_LEFT,
  challengeCookie,
  clearChallengeCookie,
  hashPassword,
  verifyPassword,
  dummyHash,
  newSessionToken,
  hashToken,
  sessionExpiry,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
};
