// Optional TOTP two-factor authentication (RFC 4226 / RFC 6238).
//
// Secrets are 160-bit random values shown once as base32 during setup
// and stored AES-256-GCM encrypted, never in plain text. Recovery
// codes are shown once and stored only as SHA-256 hashes. Verification
// accepts the current 30 second step plus one step either side for
// clock drift, and the caller records the accepted counter so the
// same code cannot be replayed.
const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const PERIOD_SECONDS = 30;
const DIGITS = 6;
const RECOVERY_CODE_COUNT = 10;

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 secret.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function groupSecret(secret) {
  return String(secret).replace(/(.{4})/g, '$1 ').trim();
}

// Keep the URI short enough for a version 8 QR code (see lib/qr.js).
// The issuer rides in the label; the account email is included when it
// fits, otherwise the label is just the issuer.
function otpauthUrl(secret, accountEmail) {
  const label = 'Nautilus:' + accountEmail;
  const params = '?secret=' + secret +
    '&issuer=Nautilus&algorithm=SHA1&digits=' + DIGITS +
    '&period=' + PERIOD_SECONDS;
  const full = 'otpauth://totp/' + encodeURIComponent(label) + params;
  if (Buffer.byteLength(full) <= 152) return full;
  return 'otpauth://totp/Nautilus' + params;
}

function hotp(secretBase32, counter) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hash = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const binary = ((hash[offset] & 0x7f) << 24) |
    ((hash[offset + 1] & 0xff) << 16) |
    ((hash[offset + 2] & 0xff) << 8) |
    (hash[offset + 3] & 0xff);
  return String(binary % (10 ** DIGITS)).padStart(DIGITS, '0');
}

function counterFor(timeMs) {
  return Math.floor(timeMs / 1000 / PERIOD_SECONDS);
}

function totp(secretBase32, timeMs = Date.now()) {
  return hotp(secretBase32, counterFor(timeMs));
}

// Returns the accepted counter, or null. lastCounter blocks replay of
// a code that was already used, including the setup confirmation code.
function verifyTotp(secretBase32, code, options = {}) {
  const clean = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const now = options.timeMs == null ? Date.now() : options.timeMs;
  const last = options.lastCounter == null ? -1 : Number(options.lastCounter);
  const current = counterFor(now);
  for (const counter of [current, current - 1, current + 1]) {
    if (counter <= last) continue;
    const expected = hotp(secretBase32, counter);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) {
      return counter;
    }
  }
  return null;
}

// ---------- recovery codes ----------
// Format XXXX-XXXX-XXXX from the base32 alphabet (60 bits each).
function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = [];
  while (codes.length < count) {
    const raw = base32Encode(crypto.randomBytes(8)).slice(0, 12);
    const code = raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12);
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
}

function hashRecoveryCode(code) {
  return crypto.createHash('sha256')
    .update('nautilus-recovery:' + normalizeRecoveryCode(code)).digest('hex');
}

function looksLikeRecoveryCode(code) {
  return normalizeRecoveryCode(code).length === 12 &&
    !/^\d{6}$/.test(String(code || '').replace(/\s/g, ''));
}

// ---------- secret encryption at rest ----------
// Same env secret as the Gorgias connection key, different domain
// separator, so rotating INTEGRATION_SECRET_KEY also makes saved 2FA
// secrets unreadable (users then need an admin 2FA reset).
function encryptionKey() {
  const secret = process.env.INTEGRATION_SECRET_KEY ||
    process.env.SESSION_SECRET || process.env.OPENAI_API_KEY || '';
  if (!secret) {
    throw Object.assign(new Error(
      'Server is missing INTEGRATION_SECRET_KEY, so two-factor secrets cannot be stored safely yet.'),
    { status: 503, code: 'totp_secret_missing' });
  }
  return crypto.createHash('sha256').update('nautilus-totp:' + secret).digest();
}

function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'),
    body.toString('base64url')].join(':');
}

function decryptSecret(stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw Object.assign(new Error(
      'Saved two-factor secret could not be read. Ask support to reset two-factor authentication.'),
    { status: 500, code: 'totp_secret_unreadable' });
  }
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', encryptionKey(), Buffer.from(parts[1], 'base64url'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final(),
    ]).toString('utf8');
  } catch {
    throw Object.assign(new Error(
      'Saved two-factor secret could not be read. Ask support to reset two-factor authentication.'),
    { status: 500, code: 'totp_secret_unreadable' });
  }
}

module.exports = {
  PERIOD_SECONDS,
  DIGITS,
  RECOVERY_CODE_COUNT,
  base32Encode,
  base32Decode,
  generateSecret,
  groupSecret,
  otpauthUrl,
  hotp,
  totp,
  counterFor,
  verifyTotp,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  hashRecoveryCode,
  looksLikeRecoveryCode,
  encryptSecret,
  decryptSecret,
};
