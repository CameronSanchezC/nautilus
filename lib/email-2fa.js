// Email-code two-factor authentication.
//
// Codes are 6 digits from a crypto-random source, live 10 minutes,
// work once, and die after 5 wrong tries. Only an HMAC of the code is
// stored, keyed with the same server secret family as the TOTP secret
// encryption (lib/totp.js), so a database leak does not let anyone
// brute-force the million possible codes offline. The hash is bound
// to the user and the purpose (setup, login, or account change), so a
// code issued for one step cannot be replayed at another. Codes are
// never logged; the email subject never carries the code either.
const crypto = require('crypto');

const CODE_DIGITS = 6;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const PURPOSES = ['setup', 'login', 'change'];

function generateEmailCode() {
  return String(crypto.randomInt(0, 10 ** CODE_DIGITS))
    .padStart(CODE_DIGITS, '0');
}

function cleanEmailCode(code) {
  return String(code || '').replace(/\s/g, '');
}

function looksLikeEmailCode(code) {
  return new RegExp('^\\d{' + CODE_DIGITS + '}$')
    .test(cleanEmailCode(code));
}

function hmacKey() {
  const secret = process.env.INTEGRATION_SECRET_KEY ||
    process.env.SESSION_SECRET || process.env.OPENAI_API_KEY || '';
  if (!secret) {
    throw Object.assign(new Error(
      'Server is missing INTEGRATION_SECRET_KEY, so email codes cannot be stored safely yet.'),
    { status: 503, code: 'email_2fa_secret_missing' });
  }
  return crypto.createHash('sha256')
    .update('nautilus-email-2fa:' + secret).digest();
}

function hashEmailCode(userId, purpose, code) {
  return crypto.createHmac('sha256', hmacKey())
    .update(String(userId) + ':' + purpose + ':' + cleanEmailCode(code))
    .digest('hex');
}

// Constant-time compare of the stored hash against the entered code.
function emailCodeMatches(userId, purpose, code, storedHash) {
  if (!storedHash || !looksLikeEmailCode(code)) return false;
  const expected = Buffer.from(String(storedHash), 'hex');
  const actual = Buffer.from(hashEmailCode(userId, purpose, code), 'hex');
  return expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual);
}

module.exports = {
  CODE_DIGITS,
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  RESEND_COOLDOWN_MS,
  PURPOSES,
  generateEmailCode,
  cleanEmailCode,
  looksLikeEmailCode,
  hashEmailCode,
  emailCodeMatches,
};
