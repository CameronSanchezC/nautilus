// Gorgias pull integration.
//
// Gorgias HTTP integrations cannot pass a ticket attachment URL as a
// variable, so the flow is reversed: Gorgias sends Nautilus the ticket id,
// Nautilus pulls the ticket messages from the Gorgias REST API with the
// account's own credentials, downloads the first customer photo it finds,
// checks it, then posts the verdict back as a private internal note + tag.
//
// Auth is HTTP Basic with the agent email as username and the Gorgias REST
// API key as password (Settings -> REST API in Gorgias). The key must be
// stored reversibly, so it is encrypted at rest with AES-256-GCM using a
// key derived from INTEGRATION_SECRET_KEY (fall back to SESSION_SECRET,
// then OPENAI_API_KEY, so existing deploys work before the dedicated
// secret is set; set INTEGRATION_SECRET_KEY before saving a connection,
// changing it later makes saved keys unreadable).
const crypto = require('crypto');
const { fetchImageUrl, ALLOWED_MIME } = require('./image-fetch');

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif)(\?|#|$)/i;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

function gorgiasError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

// ---------- secret encryption ----------
function encryptionKey() {
  const secret = process.env.INTEGRATION_SECRET_KEY ||
    process.env.SESSION_SECRET || process.env.OPENAI_API_KEY || '';
  if (!secret) {
    throw gorgiasError(503, 'integration_secret_missing',
      'Server is missing INTEGRATION_SECRET_KEY, so Gorgias keys cannot be stored safely yet.');
  }
  return crypto.createHash('sha256').update('nautilus-integration:' + secret).digest();
}

function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'),
    body.toString('base64url')].join(':');
}

function decryptSecret(stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw gorgiasError(500, 'gorgias_key_unreadable',
      'Saved Gorgias key could not be read. Reconnect Gorgias in the dashboard.');
  }
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', encryptionKey(), Buffer.from(parts[1], 'base64url'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final(),
    ]).toString('utf8');
  } catch {
    throw gorgiasError(500, 'gorgias_key_unreadable',
      'Saved Gorgias key could not be read. Reconnect Gorgias in the dashboard.');
  }
}

// ---------- connection input ----------
function normalizeSubdomain(raw) {
  let value = String(raw || '').trim().toLowerCase();
  value = value.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  value = value.replace(/\.gorgias\.com$/, '');
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) return '';
  return value;
}

function basicAuthHeader(email, apiKey) {
  return 'Basic ' + Buffer.from(String(email) + ':' + String(apiKey)).toString('base64');
}

function apiBase(subdomain) {
  // Test-only override so local mocks can stand in for Gorgias. Never
  // honored outside NODE_ENV=test, so production always talks to Gorgias.
  if (process.env.NODE_ENV === 'test' && process.env.GORGIAS_API_BASE_URL) {
    return process.env.GORGIAS_API_BASE_URL.replace(/\/$/, '');
  }
  return 'https://' + subdomain + '.gorgias.com';
}

// One Gorgias REST call. creds: { subdomain, email, apiKey }.
// options.fetchImpl exists for unit tests.
async function gorgiasRequest(creds, method, apiPath, body, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 15000;
  let res;
  try {
    res = await fetchImpl(apiBase(creds.subdomain) + apiPath, {
      method,
      headers: {
        Authorization: basicAuthHeader(creds.email, creds.apiKey),
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw gorgiasError(502, 'gorgias_unreachable',
      'Could not reach Gorgias. Check the subdomain and try again.');
  }
  const text = await res.text().catch(() => '');
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { /* empty/non-JSON body */ } }
  if (res.status === 401 || res.status === 403) {
    throw gorgiasError(502, 'gorgias_auth_failed',
      'Gorgias rejected the saved email or API key. Reconnect Gorgias in the dashboard.');
  }
  if (res.status === 404) {
    throw gorgiasError(404, 'gorgias_not_found',
      'Gorgias could not find that ticket. Check the ticket id and subdomain match.');
  }
  if (res.status < 200 || res.status >= 300) {
    throw gorgiasError(502, 'gorgias_error',
      'Gorgias returned HTTP ' + res.status + '. Try again in a minute.');
  }
  return data;
}

// Messages come back as { data: [...] } on list endpoints, bare array on
// some shapes. Accept both.
function messageList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.data)) return data.data;
  if (data && Array.isArray(data.messages)) return data.messages;
  return [];
}

function isImageAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  const url = String(att.url || att.attachment_url || att.href || '');
  if (!url) return false;
  const type = String(att.content_type || att.contentType || att.mime_type || '')
    .split(';')[0].trim().toLowerCase();
  if (type && !ALLOWED_MIME.includes(type)) return false;
  if (!type && !IMAGE_EXT_RE.test(url) && !IMAGE_EXT_RE.test(String(att.name || ''))) return false;
  const size = Number(att.size);
  if (Number.isFinite(size) && size > MAX_ATTACHMENT_BYTES) return false;
  return true;
}

// Stable identity for one attachment, for dedupe. Signed URLs change, so
// prefer the attachment id, then name+size, then the URL path.
function attachmentKey(ticketId, att) {
  const raw = att.id != null ? 'id:' + att.id
    : (att.name || att.size) ? 'file:' + (att.name || '') + ':' + (att.size || '')
    : 'url:' + String(att.url || '').split('?')[0];
  return crypto.createHash('sha256')
    .update(String(ticketId) + '|' + raw).digest('hex').slice(0, 32);
}

// ---------- damage-only filter ----------
// Pull mode fires on every ticket message, but only damage and refund
// claims should spend a check. A ticket counts as a damage claim when
// the subject or a customer message uses one of these words. Word
// boundaries keep lookalikes out: "cracker", "breakfast", and "ripe"
// do not match. Plain "return" and "break" are left out on purpose:
// return-label questions and "give me a break" are not damage claims.
const DAMAGE_CLAIM_PATTERNS = [
  /\bdamag(?:e|ed|es|ing)\b/,
  /\b(?:broken|broke)\b/,
  /\bcrack(?:ed|s|ing)?\b/,
  /\bleak(?:ed|s|ing|age|y)?\b/,
  /\bspill(?:ed|s|ing)?\b/,
  /\bspilt\b/,
  /\bdefect(?:ive|s)?\b/,
  /\bfaulty\b/,
  /\brefund(?:ed|s|ing)?\b/,
  /\breplac(?:e|ed|ement|ements|ing)\b/,
  /\bshatter(?:ed|s|ing)?\b/,
  /\btorn\b/,
  /\btear(?:s|ing)?\b/,
  /\brip(?:ped|s|ping)?\b/,
  /\bdent(?:ed|s)?\b/,
  /\bcrush(?:ed|es|ing)?\b/,
  /\bsmash(?:ed|es|ing)?\b/,
  /\bburst\b/,
  /\bpunctur(?:e|ed|es|ing)\b/,
  /\bmelt(?:ed|s|ing)?\b/,
  /\bexplod(?:e|ed|es|ing)\b/,
  /\bscratched\b/,
  /\bstained\b/,
  /\bcontaminat(?:ed|ion)\b/,
  /\bmou?ldy?\b/,
  /\b(?:ruined|destroyed|unusable)\b/,
  /\bnot working\b/,
  /\bstopped working\b/,
  /\bdoes ?n'?t work\b/,
  /\bwon'?t (?:turn on|work|open|close)\b/,
];

// Returns the matched damage or refund word, or null when the text
// does not read as a damage claim.
function damageClaimMatch(text) {
  const haystack = String(text || '').toLowerCase();
  for (const pattern of DAMAGE_CLAIM_PATTERNS) {
    const match = haystack.match(pattern);
    if (match) return match[0];
  }
  return null;
}

const stripHtml = (s) => String(s || '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#0?39;|&apos;/gi, "'")
  .replace(/\s+/g, ' ')
  .trim();

// Customer words only: agent replies and internal notes do not turn a
// ticket into a damage claim, and our own verdict note must not either.
function customerMessageText(messages) {
  const parts = [];
  for (const msg of messages || []) {
    if (!msg || msg.from_agent) continue;
    if (msg.channel === 'internal-note' || msg.public === false) continue;
    const text = msg.body_text || msg.stripped_text ||
      stripHtml(msg.body_html || '');
    if (msg.subject) parts.push(String(msg.subject));
    if (text) parts.push(String(text).slice(0, 4000));
  }
  return parts.join('\n').slice(0, 20000);
}

// Newest customer photo first: the HTTP trigger fires on the newest
// message, so its attachment is the one to check. Internal notes are
// skipped, which also stops our own verdict note from retriggering.
function findImageAttachment(messages) {
  const sorted = [...messages].sort((a, b) =>
    new Date(b.created_datetime || b.sent_datetime || 0) -
    new Date(a.created_datetime || a.sent_datetime || 0));
  for (const pass of ['customer', 'any']) {
    for (const msg of sorted) {
      if (!msg || msg.channel === 'internal-note' || msg.public === false) continue;
      if (pass === 'customer' && msg.from_agent) continue;
      const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
      const att = atts.find(isImageAttachment);
      if (att) return { attachment: att, message: msg };
    }
  }
  return null;
}

// Locate the newest customer photo on a ticket without downloading it,
// so callers can dedupe on attachmentKey before paying for the download.
// Returns null when the ticket has no usable image attachment (normal
// for most tickets).
async function locateTicketImage(creds, ticketId, options = {}) {
  // Current list-messages endpoint; the per-ticket variant is deprecated.
  const data = await gorgiasRequest(creds, 'GET',
    '/api/messages?ticket_id=' + encodeURIComponent(ticketId) +
    '&limit=100&order_by=created_datetime:desc',
    undefined, options);
  const messages = messageList(data);
  const found = findImageAttachment(messages);
  if (!found) return null;
  const att = found.attachment;
  return {
    attachment: att,
    url: String(att.url || att.attachment_url || att.href),
    attachmentKey: attachmentKey(ticketId, att),
    attachmentName: String(att.name || '').slice(0, 120),
    // For the damage-only filter, so the caller can decide before
    // downloading the photo or spending a check.
    customerText: customerMessageText(messages),
  };
}

// Download a located ticket photo.
async function downloadTicketImage(creds, located, options = {}) {
  const url = located.url;
  // Only send Gorgias credentials to Gorgias hosts. Attachment URLs in a
  // ticket are customer-influenced; leaking Basic auth to a third-party
  // host would hand over the account key. image-fetch also strips the
  // header if a redirect leaves the original host.
  let headers;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === creds.subdomain + '.gorgias.com' || host.endsWith('.gorgias.com')) {
      headers = { Authorization: basicAuthHeader(creds.email, creds.apiKey) };
    }
  } catch { /* fetchImageUrl reports the bad URL */ }
  const fetchImage = options.fetchImage || fetchImageUrl;
  const image = await fetchImage(url, {
    headers,
    // Test mocks serve the photo from localhost over http.
    ...(process.env.NODE_ENV === 'test'
      ? { allowPrivate: true, allowHttp: true } : {}),
  });
  return {
    ...image,
    attachmentKey: located.attachmentKey,
    attachmentName: located.attachmentName,
  };
}

// Locate + download in one call.
async function pullTicketImage(creds, ticketId, options = {}) {
  const located = await locateTicketImage(creds, ticketId, options);
  if (!located) return null;
  return downloadTicketImage(creds, located, options);
}

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// Private internal note. public:false + channel internal-note means the
// customer never sees it.
async function postInternalNote(creds, ticketId, noteText, subject, options = {}) {
  return gorgiasRequest(creds, 'POST',
    '/api/tickets/' + encodeURIComponent(ticketId) + '/messages', {
      sender: { email: creds.email },
      body_text: noteText,
      body_html: escapeHtml(noteText).replace(/\n/g, '<br>'),
      channel: 'internal-note',
      public: false,
      from_agent: true,
      via: 'api',
      subject: String(subject || 'Nautilus photo check').slice(0, 200),
    }, options);
}

async function addTicketTag(creds, ticketId, tag, options = {}) {
  return gorgiasRequest(creds, 'POST',
    '/api/tickets/' + encodeURIComponent(ticketId) + '/tags',
    { names: [tag] }, options);
}

async function testConnection(creds, options = {}) {
  await gorgiasRequest(creds, 'GET', '/api/tickets?limit=1', undefined, options);
  return true;
}

module.exports = {
  encryptSecret, decryptSecret, normalizeSubdomain, basicAuthHeader,
  gorgiasRequest, messageList, isImageAttachment, attachmentKey,
  damageClaimMatch, customerMessageText,
  findImageAttachment, locateTicketImage, downloadTicketImage,
  pullTicketImage, postInternalNote, addTicketTag,
  testConnection,
};
