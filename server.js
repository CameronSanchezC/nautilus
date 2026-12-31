// Nautilus, standalone server. One dependency (pg) when DATABASE_URL is set;
// otherwise a JSON file store with the same interface (see lib/store.js).
const http = require('http');
process.on('unhandledRejection', (err) => console.error('[nautilus] unhandled rejection:', err && err.message));
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStore } = require('./lib/store');
const { fetchImageUrl } = require('./lib/image-fetch');
const auth = require('./lib/auth');
const stripe = require('./lib/stripe');
const emailLib = require('./lib/email');
const totp = require('./lib/totp');
const { qrSvg } = require('./lib/qr');
const gorgias = require('./lib/gorgias');
const { readLocalProvenance } = require('./lib/c2pa');
const { analyzePhotoSource } = require('./lib/photo-source');
const googleVision = require('./lib/google-vision');
const { TEXT_AUDIT_PROMPT, prepareImage, makeQuadrantCrops, normalizeFinding, mergeTextAudit, applyTextGuardrail, badTextFindings } = require('./lib/text-audit');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // ~8MB decoded
const MAX_BODY_BYTES = 12 * 1024 * 1024; // base64 overhead + JSON
const ANALYZE_WINDOW_MS = 60 * 60 * 1000; // API key rate window
// Anonymous demo caps, rolling 24 hours, persisted in the store so
// deploys do not reset them. The global cap protects the OpenAI
// credit even if someone rotates emails. Env can tune both, but
// defaults are the product rule: 2 per person, 50 total.
const positiveIntEnv = (name, fallback) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const DEMO_DAILY_LIMIT = positiveIntEnv('DEMO_DAILY_LIMIT', 2); // per email+IP
const DEMO_GLOBAL_DAILY_LIMIT = positiveIntEnv('DEMO_GLOBAL_DAILY_LIMIT', 50);
// Demo verdict emails get their own recipient cap, so rotating IPs
// cannot turn the demo into a way to spam one inbox.
const DEMO_EMAIL_DAILY_LIMIT = positiveIntEnv('DEMO_EMAIL_DAILY_LIMIT', 2);
const DEMO_EMAIL_GLOBAL_DAILY_LIMIT =
  positiveIntEnv('DEMO_EMAIL_GLOBAL_DAILY_LIMIT', 50);
const DEMO_WINDOW_MS = 24 * 60 * 60 * 1000;
const LOGIN_LIMIT = 10; // per email+IP per 15 minutes
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const store = createStore();
const emailService = emailLib.createEmailService();
const storeReady = store.init().catch((err) => {
  console.error('[nautilus] storage init failed:', err.message);
  throw err;
});

// ---------- helpers ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();
const clientIp = (req) =>
  (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

const rateBuckets = new Map();
function rateHits(key, windowMs) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  rateBuckets.set(key, hits);
  return hits;
}
function rateLimited(key, limit, windowMs = ANALYZE_WINDOW_MS) {
  const hits = rateHits(key, windowMs);
  if (hits.length >= limit) return true;
  hits.push(Date.now());
  return false;
}
// Demo gate: check both caps before consuming either, so a global-cap
// block does not burn the visitor's own 2, and vice versa. Hits are
// persisted in the store (demo_cap_hits / demoCapHits, hashed
// buckets), so a deploy or restart does not reset the caps.
// Returns the block reason (or null when the check may run) plus
// remaining counts, so the client can swap to Start free at zero.
function demoCapBlock(email, ip) {
  return store.consumeDemoCap({
    namespace: 'demo',
    personalKey: email + '|' + ip,
    personalLimit: DEMO_DAILY_LIMIT,
    globalLimit: DEMO_GLOBAL_DAILY_LIMIT,
    windowMs: DEMO_WINDOW_MS,
  });
}
// Same persisted check-before-consume shape for demo verdict emails.
// The personal bucket is the recipient alone, with no IP in the key.
function demoEmailCapBlock(email) {
  return store.consumeDemoCap({
    namespace: 'demo-email',
    personalKey: email,
    personalLimit: DEMO_EMAIL_DAILY_LIMIT,
    globalLimit: DEMO_EMAIL_GLOBAL_DAILY_LIMIT,
    windowMs: DEMO_WINDOW_MS,
  });
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders || {}),
  });
  res.end(body);
}

const adminEmails = () => (process.env.ADMIN_EMAILS || 'cameronsanchezc@gmail.com')
  .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const isAdmin = (user) => Boolean(user) && adminEmails().includes(normEmail(user.email));

// ---------- team seats ----------
// A seat is its own login with a role on someone else's account:
//   owner  - billing, plan, team, integrations, checks
//   admin  - team invites/removals (members only), integrations, checks
//   member - checks and shared history only
// The owner's plan, checks limit, API keys, and Gorgias connection are
// shared by the whole team. `user.account` is that owner (or the user
// themself); plan and billing always read from the account, never
// from a seat's own row.
const SEAT_LIMITS = { free: 3, starter: 10, growth: 25, scale: 100 };
const seatLimitFor = (plan) =>
  SEAT_LIMITS[String(plan || 'free').toLowerCase()] || SEAT_LIMITS.free;
const teamRoleOf = (user) => !user ? null
  : user.teamOwnerId
    ? (user.teamRole === 'admin' ? 'admin' : 'member')
    : 'owner';
const accountOf = (user) => (user && user.account) || user;
const canManageTeam = (user) =>
  ['owner', 'admin'].includes(teamRoleOf(user));

// Attach the account owner to a seat. Returns null when the owner is
// gone or suspended, so a suspended account locks the whole team out.
async function withAccount(user) {
  if (!user) return null;
  if (!user.teamOwnerId) { user.account = user; return user; }
  const owner = await store.getUserById(user.teamOwnerId);
  if (!owner || owner.isSuspended) return null;
  user.account = owner;
  return user;
}

// Integrations (API keys, Gorgias, direct API) are a paid-plan feature.
// The Free plan is dashboard checks only. Admins always have access, so
// Cameron's own Free account keeps its live Gorgias connection working.
// Team members never manage integrations; owners and team admins do,
// on the account's plan.
const hasIntegrationAccess = (user) => Boolean(user) &&
  teamRoleOf(user) !== 'member' &&
  (isAdmin(user) ||
   String(accountOf(user).plan || 'free').toLowerCase() !== 'free');
const INTEGRATION_UPGRADE_ERROR =
  'Integrations are on paid plans. Upgrade to Starter or Growth to ' +
  'connect Gorgias or use the API. Your free dashboard checks still work.';
// Sends the 403 itself; returns true when access is allowed.
function requireIntegrationAccess(res, user) {
  if (hasIntegrationAccess(user)) return true;
  sendJson(res, 403, { error: INTEGRATION_UPGRADE_ERROR, code: 'upgrade_required' });
  return false;
}

function publicUser(user) {
  const account = accountOf(user);
  return {
    id: user.id,
    isAdmin: isAdmin(user),
    integrationsAccess: hasIntegrationAccess(user),
    email: user.email,
    name: user.name,
    company: account.company,
    plan: account.plan,
    checksLimit: account.checksLimit,
    team: {
      role: teamRoleOf(user),
      ownerId: account.id,
      ownerEmail: account.email,
      ownerName: account.name || '',
      seatLimit: seatLimitFor(account.plan),
    },
    emailVerified: Boolean(user.emailVerified),
    twoFactorEnabled: Boolean(user.twoFactorEnabled),
    recoveryCodesRemaining: user.recoveryCodesRemaining || 0,
    emailVerifiedAt: user.emailVerifiedAt || null,
    subscriptionStatus: account.subscriptionStatus || null,
    currentPeriodEnd: account.currentPeriodEnd || null,
    // The account's Scale terms, when it has any.
    scaleAmountCents: account.scaleAmountCents == null ? null : account.scaleAmountCents,
    scaleChecksLimit: account.scaleChecksLimit == null ? null : account.scaleChecksLimit,
    scaleStatus: account.scaleStatus || null,
    hasBillingAccount: Boolean(account.stripeCustomerId),
    notifications: user.notifications ||
      { usageEmail: true, failureEmail: true },
    // Admin alert toggles are separate and only shown to admins.
    ...(isAdmin(user)
      ? { adminNotifications: user.adminNotifications ||
          { usageEmail: true, failureEmail: true } }
      : {}),
    createdAt: user.createdAt,
  };
}

async function usageFor(user) {
  const account = accountOf(user);
  const used = await store.countChecksThisMonth(account.id);
  return {
    plan: account.plan,
    used,
    limit: account.checksLimit,
    remaining: Math.max(0, account.checksLimit - used),
  };
}

async function currentUser(req) {
  const token = auth.parseCookies(req)[auth.SESSION_COOKIE];
  if (!token) return null;
  const user = await store.getSessionUser(auth.hashToken(token));
  // Suspended accounts lose access immediately, existing sessions included.
  if (user && user.isSuspended) return null;
  return withAccount(user);
}

// Sliding 30-day session: when a signed-in user is active and under
// half the window is left, renew both the stored session and the
// cookie back to a full 30 days. Runs on the page/API loads the
// dashboard and admin make, never on login/logout (those set or clear
// the cookie themselves).
async function renewSessionIfNeeded(req, res) {
  const token = auth.parseCookies(req)[auth.SESSION_COOKIE];
  if (!token) return;
  const user = await store.getSessionUser(auth.hashToken(token));
  if (!user || user.isSuspended || !user.sessionExpiresAt) return;
  const msLeft = new Date(user.sessionExpiresAt).getTime() - Date.now();
  const renewAt = auth.SESSION_RENEW_WHEN_DAYS_LEFT * 24 * 60 * 60 * 1000;
  if (msLeft > renewAt) return;
  if (await store.extendSession(auth.hashToken(token), auth.sessionExpiry())) {
    res.setHeader('Set-Cookie', auth.sessionCookie(req, token));
  }
}

async function startSession(req, res, user, status = 200, extra = {}, extraCookies = []) {
  user = (await withAccount(user)) || user;
  const token = auth.newSessionToken();
  await store.createSession(auth.hashToken(token), user.id, auth.sessionExpiry());
  sendJson(res, status, { ok: true, user: publicUser(user), ...extra },
    { 'Set-Cookie': [auth.sessionCookie(req, token), ...extraCookies] });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      // Do NOT req.destroy() here: killing the socket mid-upload makes the
      // browser fetch reject with a bare network error, so the user sees a
      // generic "check your connection" instead of the real 413. Discard
      // the bytes, drain the request, then reject so the handler can send
      // a proper JSON error.
      if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        return reject(Object.assign(
          new Error('That photo is too large to check. Try a smaller copy or a screenshot of it.'),
          { status: 413, code: 'image_too_large' }));
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { return resolve(JSON.parse(text)); } catch { /* fall through */ }
      // Tolerate form-encoded bodies (some HTTP-integration tools send them).
      if (/application\/x-www-form-urlencoded/.test(req.headers['content-type'] || '')) {
        return resolve(Object.fromEntries(new URLSearchParams(text)));
      }
      reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
    });
    req.on('error', reject);
  });
}

// Raw body for Stripe webhooks: signature verification needs exact bytes.
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('Request too large'), { status: 413 }));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

const appOrigin = (req) =>
  (process.env.APP_URL || '').replace(/\/$/, '') ||
  ((req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() + '://' + req.headers.host);

// Two hosts, one app: nautiluscx.com is the marketing site,
// app.nautiluscx.com is login + dashboard + admin. The session
// cookie is host-only (lib/auth.js sets no Domain), so signing in on
// the app host never signs anyone in on the marketing host, and
// the marketing page stays viewable while signed in.
// APP_SUBDOMAIN_LIVE gates the marketing -> app redirects
// and account links in email/Stripe returns: flip it to 1 only after
// DNS + the Render custom domain serve https://app.nautiluscx.com,
// so deploying this code first cannot strand anyone on a dead login.
// The app host itself always behaves as the app host, so it
// can be verified before the flip. Unknown hosts (localhost, the
// onrender URL) keep the legacy single-host behavior as a fallback.
const APP_HOST = 'app.nautiluscx.com';
const MARKETING_HOST = 'nautiluscx.com';
const appSubdomainLive = () =>
  ['1', 'true', 'yes'].includes(
    String(process.env.APP_SUBDOMAIN_LIVE || '').trim().toLowerCase());
const requestHost = (req) =>
  String(req.headers.host || '').toLowerCase().split(':')[0];
const isAppHost = (req) => requestHost(req) === APP_HOST;
const isMarketingHost = (req) =>
  appSubdomainLive() && requestHost(req) === MARKETING_HOST;
// Pages that live on the app host.
const ACCOUNT_PAGES = new Set([
  '/login', '/signup', '/dashboard', '/admin',
  '/forgot-password', '/reset-password', '/verify-email',
  '/accept-invite',
]);
// Origin for anything a customer clicks to reach their account:
// email verify/reset links, welcome/billing dashboard links, Stripe
// checkout and portal returns. Before the flip it stays the current
// origin, so no email or checkout points at a host that is not live.
const accountOrigin = (req) => {
  if (process.env.ACCOUNT_URL) {
    return process.env.ACCOUNT_URL.replace(/\/$/, '');
  }
  if (appSubdomainLive() || isAppHost(req)) {
    return 'https://' + APP_HOST;
  }
  return appOrigin(req);
};

// ---------- transactional email ----------
// Sends never throw: lib/email logs and returns { ok:false, skipped }
// when unconfigured or when the provider fails, so account and billing
// flows keep working before SMTP/Resend is set up. Links and tokens in
// email bodies are never logged.
async function recordEmailLog(entry) {
  try {
    return await store.addEmailLog(entry);
  } catch (err) {
    // The audit log must never break signup, billing, or a demo.
    console.error('[nautilus] email log failed:', err.message);
    return null;
  }
}

async function sendEmailContent({ template, to, content, subjectPrefix = '' }) {
  const subject = subjectPrefix + content.subject;
  const result = await emailService.send({
    template, to, ...content, subject,
  });
  const log = await recordEmailLog({
    template,
    recipient: normEmail(to),
    subject,
    provider: result.provider || emailService.provider,
    status: result.ok ? 'sent' : (result.skipped ? 'skipped' : 'failed'),
    providerId: result.id || null,
    error: result.error || '',
  });
  return { ...result, log };
}

async function sendTemplateEmail(template, to, data, options = {}) {
  const content = emailLib.templates[template](data);
  return sendEmailContent({
    template: options.logTemplate || template,
    to,
    content,
    subjectPrefix: options.subjectPrefix || '',
  });
}

async function issueEmailVerification(req, user) {
  const token = auth.newSessionToken();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const updated = await store.createEmailVerification(
    user.id, auth.hashToken(token), expiresAt);
  return {
    user: updated || user,
    expiresAt,
    url: accountOrigin(req) + '/verify-email?token=' + encodeURIComponent(token),
  };
}

async function issuePasswordReset(req, user) {
  const token = auth.newSessionToken();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const updated = await store.createPasswordReset(
    user.id, auth.hashToken(token), expiresAt);
  if (!updated) return null;
  return {
    user: updated,
    expiresAt,
    url: accountOrigin(req) + '/reset-password?token=' + encodeURIComponent(token),
  };
}

async function sendWelcomeEmail(req, user, options = {}) {
  const verification = await issueEmailVerification(req, user);
  const result = await sendTemplateEmail('welcome', user.email, {
    name: user.name,
    appUrl: accountOrigin(req),
    verifyUrl: verification.url,
    planName: options.planName ||
      (stripe.PLANS[user.plan] ? stripe.PLANS[user.plan].name : 'Free'),
    adminCreated: Boolean(options.adminCreated),
  });
  return { user: verification.user, result };
}

// ---------- notification alerts ----------
// Two separate sets of email toggles: customers control alerts about
// their own account, admins control alerts about customers and system
// failures. Usage alerts fire once per threshold (80%, then 100%) per
// counting period. Failure alerts throttle to once an hour per source
// so an outage cannot flood an inbox. Claims are persisted in the
// store, so deploys and restarts cannot re-send an alert. Sending is
// fire-and-forget: an alert must never slow or fail a check.
const USAGE_ALERT_THRESHOLDS = [80, 100];

function usagePeriodKey(user) {
  const now = new Date();
  const month = now.getUTCFullYear() + '-' +
    String(now.getUTCMonth() + 1).padStart(2, '0');
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const resetAt = user.usageResetAt ? new Date(user.usageResetAt).getTime() : 0;
  // An admin usage reset starts a fresh counting window, so it also
  // starts a fresh set of threshold alerts.
  return resetAt > monthStart ? month + '|reset:' + user.usageResetAt : month;
}

function planLabel(plan) {
  return stripe.PLANS[plan] ? stripe.PLANS[plan].name
    : String(plan || 'Free').replace(/^./, (c) => c.toUpperCase());
}

async function adminRecipients() {
  try {
    return await store.getUsersByEmails(adminEmails());
  } catch (err) {
    console.error('[nautilus] admin recipients lookup failed:', err.message);
    return [];
  }
}

async function notifyUsage(user, usage, appUrl) {
  if (!user || !usage || !usage.limit) return;
  const pct = (usage.used / usage.limit) * 100;
  const threshold = [...USAGE_ALERT_THRESHOLDS].reverse()
    .find((t) => pct >= t);
  if (!threshold) return;
  const period = usagePeriodKey(user);
  const emailed = new Set();
  const data = {
    customerName: user.name, customerEmail: user.email,
    company: user.company, planName: planLabel(usage.plan || user.plan),
    used: usage.used, limit: usage.limit, threshold, appUrl,
  };
  if (!user.notifications || user.notifications.usageEmail !== false) {
    // Claim lower thresholds too, so reaching 100% first (a lowered
    // limit, a reset) never sends a stale 80% alert afterwards.
    let claimed = false;
    for (const t of USAGE_ALERT_THRESHOLDS) {
      if (t > threshold) continue;
      const first = await store.claimNotification(
        user.id, 'usage_customer', period + '|' + t);
      if (t === threshold) claimed = first;
    }
    if (claimed) {
      emailed.add(String(user.id));
      await sendTemplateEmail('usageAlert', user.email, {
        ...data, name: user.name, audience: 'customer',
      });
    }
  }
  for (const admin of await adminRecipients()) {
    if (emailed.has(String(admin.id))) continue; // no duplicate copy
    if (admin.adminNotifications &&
        admin.adminNotifications.usageEmail === false) continue;
    let claimed = false;
    for (const t of USAGE_ALERT_THRESHOLDS) {
      if (t > threshold) continue;
      const first = await store.claimNotification(
        admin.id, 'usage_admin', user.id + '|' + period + '|' + t);
      if (t === threshold) claimed = first;
    }
    if (!claimed) continue;
    await sendTemplateEmail('usageAlert', admin.email, {
      ...data, name: admin.name, audience: 'admin',
    });
  }
}

function queueUsageNotification(user, usage, appUrl) {
  notifyUsage(user, usage, appUrl).catch((err) =>
    console.error('[nautilus] usage alert failed:', err.message));
}

async function notifyFailure({ user, source, code, appUrl }) {
  if (!user) return;
  const hour = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const cleanSource = ['dashboard', 'api', 'gorgias'].includes(source)
    ? source : 'dashboard';
  const data = {
    customerName: user.name, customerEmail: user.email,
    company: user.company, source: cleanSource,
    code: String(code || '').slice(0, 80), appUrl,
  };
  const emailed = new Set();
  if (!user.notifications || user.notifications.failureEmail !== false) {
    if (await store.claimNotification(
      user.id, 'failure_customer', cleanSource + '|' + hour)) {
      emailed.add(String(user.id));
      await sendTemplateEmail('failureAlert', user.email, {
        ...data, name: user.name, audience: 'customer',
      });
    }
  }
  for (const admin of await adminRecipients()) {
    if (emailed.has(String(admin.id))) continue;
    if (admin.adminNotifications &&
        admin.adminNotifications.failureEmail === false) continue;
    // Admin key has no customer id: one alert per source per hour,
    // even if an outage fails checks for many customers at once.
    if (!await store.claimNotification(
      admin.id, 'failure_admin', cleanSource + '|' + hour)) continue;
    await sendTemplateEmail('failureAlert', admin.email, {
      ...data, name: admin.name, audience: 'admin',
    });
  }
}

function queueFailureNotification(args) {
  notifyFailure(args).catch((err) =>
    console.error('[nautilus] failure alert failed:', err.message));
}

// Only server-side failures alert. A bad photo or a bad request is
// the caller's to fix and must not email anyone.
const isAlertableFailure = (err) =>
  Boolean(err) && ((err.status || 0) >= 500 ||
    /^(analyzer_|checker_not_configured)/.test(String(err.code || '')));

// ---------- detector prompt (evidence-first) ----------
const SYSTEM_PROMPT = `You are Nautilus, a forensic photo checker for customer-experience teams. Customers submit photos to support claims (damage, defects, wrong item, spills). Some photos are genuine, some are fully AI-generated, and some are genuine photos AI-edited to fake damage or defects. Your job is evidence-first analysis, not a gut call.

Work through the image in this order and record evidence before reaching a verdict:
1. TEXT TRANSCRIPTION: Transcribe every visible piece of text glyph-by-glyph, noting its location and orientation (normal, rotated, mirrored/reversed). Check EVERY text-bearing object, including small ones: clothing tags, labels, lids, seals, QR codes, cards, toy packaging, pet food bags, packaging scraps inside boxes. Before deciding, list each text object you can see and transcribe it, even if blurry. If letters run backwards or form nonsense, mark orientation garbled or mirrored, never normal. Upside-down text is normal if letters are correct; mirrored letters are not. Garbled, melted, nonsense, or mirror-reversed printed text is a STRONG sign of AI generation or editing; real printed packaging, labels, tags, seals, and documents do not contain reversed or gibberish lettering. A phone camera does not mirror printed text in a normal photo.
2. TEXT MIX: If some text is perfectly legible while other text in the same image is garbled or reversed, that mix implies AI EDITING of a genuine photo (the real parts stayed real; the edited region introduced fake text), rather than full generation.
3. CLAIM REGION: Identify the region the claim is about (the damage, spill, defect, or item named in the claim context, or the most claim-relevant area if none is given). Assess it closely: does the damage interact physically with its surroundings (shadows, reflections, perspective, texture continuity, edges)? Inpainted damage often sits on top of the scene rather than in it.
4. PHYSICAL PLAUSIBILITY: Materials must behave like themselves. Fabric tears fray, stretch, and follow the weave and stitching. Plastic and toy parts crack with sharp edges and keep their molded shape. Liquids pool, drip, and reflect; powder piles and clumps unevenly instead of coating like snow or foam; kibble and other dry pieces scatter as separate pieces. Bottles, jars, bags, boxes, lids, and seams keep their geometry and do not melt, warp, or merge into contents or surroundings. Melted geometry, impossible material behavior, or objects merging into each other is strong evidence of AI editing even when all text is clean.
SCENE CONSISTENCY: Check small objects, hands/fingers if present, repeated patterns, straight edges, lighting direction, reflections, and background detail for warping, duplication, or melting.
5. VERDICT: Choose exactly one:
   - "likely_real": no meaningful AI signs found.
   - "likely_ai_generated": the whole image appears synthesized.
   - "likely_ai_edited": a genuine base photo with AI-altered regions (e.g. fake damage added).
   - "uncertain": evidence is mixed or insufficient.
   HARD RULE: any garbled, nonsense, or mirror-reversed printed text anywhere in the image rules out "likely_real" and rules out risk under 70, no exceptions for small or background text. Do not rationalize reversed print as a flipped tag, label, seal, sticker, card back, or reflection. A real tag, label, or card photographed from any angle shows correct letters, never mirrored gibberish. If you transcribed any text as garbled or mirrored in textFindings, verdict must be likely_ai_edited or likely_ai_generated.
6. RISK SCORE: 0-100, the probability the photo is AI-generated or AI-edited. Garbled/reversed text should push this to at least 70. A clean genuine photo should score under 20.

This is decision support, not proof. Be specific and cite what you actually see; never invent text or objects that are not in the image.

Keep the detail short and plain. evidenceSignals: at most 4 short bullets, only things that actually matter. textFindings: report every garbled, mirrored, or unreadable text you find, but at most 2 normal ones; a list of correctly printed label lines is noise. Locations must be plain places a person would say, like "on the bottle label", "on the clothing tag", or "on the toy box"; never mention crops or positions in the image. areasToZoom: only regions that are genuinely suspicious; if nothing is suspicious, return an empty array. claimRegion: only fill this in if the claim region looks suspicious or inconsistent; if it looks normal, return an empty string. Do not add filler detail to look thorough.

Respond with ONLY a JSON object in exactly this shape:
{
  "verdict": "likely_real" | "likely_ai_generated" | "likely_ai_edited" | "uncertain",
  "riskScore": <integer 0-100>,
  "summary": "<one or two plain sentences>",
  "textFindings": [{"text": "<transcription>", "location": "<plain place, e.g. on the bottle label>", "orientation": "normal|rotated|mirrored|garbled|unreadable", "note": "<why it matters>"}],
  "claimRegion": "<only if the claim region looks suspicious, else empty string>",
  "evidenceSignals": ["<at most 4 short plain bullets>"],
  "areasToZoom": ["<only genuinely suspicious regions, else empty array>"],
  "recommendedNextStep": "<what the agent should do next>",
  "customerReply": "<a polite, non-accusatory reply the agent can copy to the customer; never accuse them of faking anything>"
}`;

// ---------- routes ----------
async function handleUnlock(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'Enter a valid work email to unlock the demo.' });
  const alreadyKnown = await store.isUnlocked(email);
  if (!alreadyKnown) {
    await store.addUnlock(email);
    console.log('[nautilus] demo unlock:', email);
  }
  sendJson(res, 200, { ok: true, alreadyKnown });
}

async function handleWaitlist(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'Enter a valid work email.' });
  const alreadyKnown = await store.upsertWaitlist({
    email,
    crm: String(body.crm || '').slice(0, 60),
    name: String(body.name || '').trim().slice(0, 120),
    company: String(body.company || '').trim().slice(0, 120),
    teamSize: String(body.teamSize || '').trim().slice(0, 40),
  });
  console.log('[nautilus] waitlist', alreadyKnown ? 'update:' : 'signup:', email);
  sendJson(res, 200, { ok: true, alreadyKnown });
}

// ---------- auth ----------
async function handleSignup(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  const name = String(body.name || '').trim().slice(0, 120);
  const company = String(body.company || '').trim().slice(0, 120);
  const password = String(body.password || '');
  if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'Enter a valid work email.' });
  if (password.length < 8) return sendJson(res, 400, { error: 'Use a password of at least 8 characters.' });
  if (password.length > 128) return sendJson(res, 400, { error: 'That password is too long.' });
  if (rateLimited('signup|' + clientIp(req), LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  const passwordHash = await auth.hashPassword(password);
  const user = await store.createUser({ email, passwordHash, name, company });
  if (!user) {
    return sendJson(res, 409, { error: 'An account with that email already exists. Log in instead.' });
  }
  console.log('[nautilus] signup:', email);
  const welcome = await sendWelcomeEmail(req, user);
  return startSession(req, res, welcome.user, 201, {
    emailVerification: {
      required: true,
      sent: welcome.result.ok,
      configured: emailService.configured,
    },
  });
}

async function handleLogin(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  const password = String(body.password || '');
  if (!EMAIL_RE.test(email) || !password) {
    return sendJson(res, 400, { error: 'Enter your email and password.' });
  }
  if (rateLimited('login|' + email + '|' + clientIp(req), LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many login attempts. Try again in a few minutes.' });
  }
  const user = await store.getUserByEmail(email);
  // Verify against a dummy hash for unknown emails so timing and the error
  // message reveal nothing about whether the account exists.
  const ok = await auth.verifyPassword(password, user ? user.passwordHash : await auth.dummyHash());
  if (!user || !ok) {
    return sendJson(res, 401, { error: 'That email and password combination does not match.' });
  }
  if (user.isSuspended || !(await withAccount(user))) {
    return sendJson(res, 403, { error: 'This account is suspended. Contact support to restore access.' });
  }
  // Optional second factor: password alone does not start a session.
  // A short-lived challenge cookie ties the code step to this login.
  const totpState = await store.getTotpState(user.id);
  if (totpState && totpState.enabled) {
    const challengeToken = auth.newSessionToken();
    await store.createTotpChallenge(auth.hashToken(challengeToken), user.id,
      new Date(Date.now() + auth.CHALLENGE_MINUTES * 60 * 1000));
    return sendJson(res, 200, { ok: true, twoFactorRequired: true },
      { 'Set-Cookie': auth.challengeCookie(req, challengeToken) });
  }
  return startSession(req, res, user);
}

// Verifies a 6-digit authenticator code or a single-use recovery code
// against the account. Successful TOTP use records the counter so the
// same code cannot be replayed; recovery codes are consumed.
async function verifySecondFactor(user, code) {
  const state = await store.getTotpState(user.id);
  if (!state || !state.enabled) return { ok: false };
  const clean = String(code || '').trim();
  if (/^\d{6}$/.test(clean.replace(/\s/g, ''))) {
    const secret = totp.decryptSecret(state.secretEncrypted);
    const counter = totp.verifyTotp(secret, clean,
      { lastCounter: state.lastCounter });
    if (counter == null) return { ok: false };
    await store.setTotpLastCounter(user.id, counter);
    return { ok: true, method: 'totp' };
  }
  if (totp.looksLikeRecoveryCode(clean)) {
    const consumed = await store.consumeRecoveryCode(
      user.id, totp.hashRecoveryCode(clean));
    return consumed ? { ok: true, method: 'recovery' } : { ok: false };
  }
  return { ok: false };
}

async function handleLoginTwoFactor(req, res) {
  const body = await readBody(req);
  const code = String(body.code || '');
  if (rateLimited('login-2fa|' + clientIp(req), LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  const token = auth.parseCookies(req)[auth.CHALLENGE_COOKIE];
  const challenge = token
    ? await store.getTotpChallenge(auth.hashToken(token)) : null;
  if (!challenge) {
    return sendJson(res, 401, {
      error: 'This login step expired. Log in again.',
      code: 'two_factor_expired',
    }, { 'Set-Cookie': auth.clearChallengeCookie(req) });
  }
  const user = await store.getUserById(challenge.userId);
  if (!user || user.isSuspended) {
    await store.deleteTotpChallenge(auth.hashToken(token));
    return sendJson(res, 403, { error: 'This account is suspended. Contact support to restore access.' },
      { 'Set-Cookie': auth.clearChallengeCookie(req) });
  }
  const result = await verifySecondFactor(user, code);
  if (!result.ok) {
    const attempts = await store.bumpTotpChallengeAttempts(auth.hashToken(token));
    if (attempts != null && attempts >= 5) {
      await store.deleteTotpChallenge(auth.hashToken(token));
      return sendJson(res, 401, {
        error: 'Too many wrong codes. Log in again.',
        code: 'two_factor_expired',
      }, { 'Set-Cookie': auth.clearChallengeCookie(req) });
    }
    return sendJson(res, 401, { error: 'That code does not match. Try the current code from your authenticator app, or a recovery code.' });
  }
  await store.deleteTotpChallenge(auth.hashToken(token));
  console.log('[nautilus] 2fa login:', user.email, '(' + result.method + ')');
  const fresh = await store.getUserById(user.id);
  return startSession(req, res, fresh || user, 200, {},
    [auth.clearChallengeCookie(req)]);
}

// Password confirmation for sensitive 2FA changes. The session user
// never carries the hash, so reload by email (login lookup shape).
async function confirmPassword(user, password) {
  if (!password) return false;
  const withHash = await store.getUserByEmail(user.email);
  if (!withHash) return false;
  return auth.verifyPassword(String(password), withHash.passwordHash);
}

async function handleTwoFactorSetup(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to set up two-factor authentication.' });
  const body = await readBody(req);
  if (rateLimited('2fa-setup|' + user.id, LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  if (user.twoFactorEnabled) {
    return sendJson(res, 409, { error: 'Two-factor authentication is already on for this account.' });
  }
  if (!(await confirmPassword(user, body.password))) {
    return sendJson(res, 401, { error: 'That password does not match.' });
  }
  const secret = totp.generateSecret();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const saved = await store.setTotpPending(
    user.id, totp.encryptSecret(secret), expiresAt);
  if (!saved) {
    return sendJson(res, 409, { error: 'Two-factor authentication is already on for this account.' });
  }
  const url = totp.otpauthUrl(secret, user.email);
  sendJson(res, 200, {
    ok: true,
    secret,
    secretGrouped: totp.groupSecret(secret),
    otpauthUrl: url,
    qrSvg: qrSvg(url, { label: 'Two-factor setup QR code' }),
    expiresAt: expiresAt.toISOString(),
  });
}

async function handleTwoFactorEnable(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to set up two-factor authentication.' });
  const body = await readBody(req);
  if (rateLimited('2fa-enable|' + user.id, LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  const state = await store.getTotpState(user.id);
  if (!state || state.enabled || !state.pendingSecretEncrypted ||
      !state.pendingExpiresAt ||
      new Date(state.pendingExpiresAt) <= new Date()) {
    return sendJson(res, 400, { error: 'This setup expired. Start setup again to get a fresh QR code.' });
  }
  const secret = totp.decryptSecret(state.pendingSecretEncrypted);
  const counter = totp.verifyTotp(secret, body.code);
  if (counter == null) {
    return sendJson(res, 401, { error: 'That code does not match. Enter the current 6-digit code from your authenticator app.' });
  }
  const recoveryCodes = totp.generateRecoveryCodes();
  const updated = await store.enableTotp(user.id,
    recoveryCodes.map((code) => totp.hashRecoveryCode(code)), counter);
  if (!updated) {
    return sendJson(res, 400, { error: 'This setup expired. Start setup again to get a fresh QR code.' });
  }
  console.log('[nautilus] 2fa enabled:', user.email);
  // Recovery codes are returned exactly once; only hashes are stored.
  sendJson(res, 200, {
    ok: true, user: publicUser(updated), recoveryCodes,
  });
}

async function handleTwoFactorDisable(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to change two-factor authentication.' });
  const body = await readBody(req);
  if (rateLimited('2fa-disable|' + user.id, LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  if (!user.twoFactorEnabled) {
    return sendJson(res, 409, { error: 'Two-factor authentication is not on for this account.' });
  }
  if (!(await confirmPassword(user, body.password))) {
    return sendJson(res, 401, { error: 'That password does not match.' });
  }
  const result = await verifySecondFactor(user, body.code);
  if (!result.ok) {
    return sendJson(res, 401, { error: 'That code does not match. Enter a current authenticator code or a recovery code.' });
  }
  const updated = await store.clearTotp(user.id);
  console.log('[nautilus] 2fa disabled:', user.email);
  sendJson(res, 200, { ok: true, user: publicUser(updated) });
}

async function handleTwoFactorRecoveryCodes(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to change two-factor authentication.' });
  const body = await readBody(req);
  if (rateLimited('2fa-recovery|' + user.id, LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  if (!user.twoFactorEnabled) {
    return sendJson(res, 409, { error: 'Two-factor authentication is not on for this account.' });
  }
  if (!(await confirmPassword(user, body.password))) {
    return sendJson(res, 401, { error: 'That password does not match.' });
  }
  const result = await verifySecondFactor(user, body.code);
  if (!result.ok) {
    return sendJson(res, 401, { error: 'That code does not match. Enter a current authenticator code or a recovery code.' });
  }
  const recoveryCodes = totp.generateRecoveryCodes();
  const updated = await store.replaceRecoveryCodes(user.id,
    recoveryCodes.map((code) => totp.hashRecoveryCode(code)));
  if (!updated) {
    return sendJson(res, 409, { error: 'Two-factor authentication is not on for this account.' });
  }
  console.log('[nautilus] 2fa recovery codes regenerated:', user.email);
  sendJson(res, 200, {
    ok: true, user: publicUser(updated), recoveryCodes,
  });
}

async function handleLogout(req, res) {
  const token = auth.parseCookies(req)[auth.SESSION_COOKIE];
  if (token) await store.deleteSession(auth.hashToken(token));
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearSessionCookie(req) });
}

// Self-serve forgot password. The response is identical whether or
// not the account exists, so it cannot be used to probe emails. The
// reset token is single-use, hashed at rest, and expires in 1 hour.
async function handleForgotPassword(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  if (!EMAIL_RE.test(email)) {
    return sendJson(res, 400, { error: 'Enter a valid work email.' });
  }
  if (rateLimited('forgot|' + email + '|' + clientIp(req), 5, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  const user = await store.getUserByEmail(email);
  if (user && !user.isSuspended) {
    const reset = await issuePasswordReset(req, user);
    if (reset) {
      await sendTemplateEmail('passwordReset', user.email, {
        name: user.name,
        resetUrl: reset.url,
      });
    }
  }
  console.log('[nautilus] password reset requested:', email);
  sendJson(res, 200, {
    ok: true,
    message: 'If an account uses that email, a password reset link is on its way.',
  });
}

async function handleVerifyEmail(req, res) {
  const body = await readBody(req);
  const token = String(body.token || '');
  if (rateLimited('verify|' + clientIp(req), LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  if (!token) {
    return sendJson(res, 400, { error: 'This verification link is invalid or has expired.' });
  }
  const user = await store.consumeEmailVerification(auth.hashToken(token));
  if (!user) {
    return sendJson(res, 400, {
      error: 'This verification link is invalid, expired, or already used.',
    });
  }
  console.log('[nautilus] email verified:', user.email);
  sendJson(res, 200, { ok: true, email: user.email, emailVerified: true });
}

async function handleResendVerification(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to verify your email.' });
  await readBody(req).catch(() => ({}));
  if (user.emailVerified) {
    return sendJson(res, 200, {
      ok: true, alreadyVerified: true, sent: false,
      configured: emailService.configured,
    });
  }
  if (rateLimited('resend-verify|' + user.id, 5, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, {
      error: 'Verification email limit reached for this hour. Try again later.',
    });
  }
  const verification = await issueEmailVerification(req, user);
  const result = await sendTemplateEmail('verify', user.email, {
    name: user.name,
    verifyUrl: verification.url,
  });
  sendJson(res, 200, {
    ok: true,
    alreadyVerified: false,
    sent: result.ok,
    configured: emailService.configured,
    message: result.ok
      ? 'Verification email sent.'
      : 'Email is not configured yet. Contact support@nautiluscx.com.',
  });
}

// Password reset links are single-use, hashed at rest, 1h expiry.
// Success invalidates all existing sessions.
async function handleResetPassword(req, res) {
  const body = await readBody(req);
  const token = String(body.token || '');
  const password = String(body.newPassword || '');
  if (rateLimited('reset|' + clientIp(req), LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  }
  if (!token) return sendJson(res, 400, { error: 'This reset link is invalid or has expired.' });
  if (password.length < 8) return sendJson(res, 400, { error: 'Use a password of at least 8 characters.' });
  if (password.length > 128) return sendJson(res, 400, { error: 'That password is too long.' });
  const user = await store.consumePasswordReset(
    auth.hashToken(token), await auth.hashPassword(password));
  if (!user) {
    return sendJson(res, 400, { error: 'This reset link is invalid, expired, or already used.' });
  }
  console.log('[nautilus] password reset completed:', user.email);
  sendJson(res, 200, { ok: true });
}

async function handleMe(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Not logged in.' });
  sendJson(res, 200, { ok: true, user: publicUser(user), usage: await usageFor(user) });
}

// Owners can edit name and company only. Admins can also change a
// customer's email, which is that customer's login identity. An
// email field in an owner's body is ignored. Partial updates are
// allowed; a present name must be non-empty, company may be cleared.
// Name/company values are trimmed, inner whitespace collapsed, and
// capped at 120 characters (rejected, not silently cut). Admin email
// values are trimmed, lowercased, format-checked, and capped at 254.
const PROFILE_MAX = 120;
const EMAIL_MAX = 254;
function parseProfile(body, options) {
  const allowEmail = Boolean(options && options.allowEmail);
  const sendError = allowEmail
    ? 'Send a name, company, or email to update.'
    : 'Send a name or company to update.';
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: sendError };
  }
  const profile = {};
  for (const field of ['name', 'company']) {
    if (!(field in body)) continue;
    if (typeof body[field] !== 'string') {
      return { error: (field === 'name' ? 'Name' : 'Company') +
        ' must be text.' };
    }
    const value = body[field].trim().replace(/\s+/g, ' ');
    if (value.length > PROFILE_MAX) {
      return { error: (field === 'name' ? 'Name' : 'Company') +
        ' must be ' + PROFILE_MAX + ' characters or fewer.' };
    }
    if (field === 'name' && !value) return { error: 'Enter a name.' };
    profile[field] = value;
  }
  if (allowEmail && 'email' in body) {
    if (typeof body.email !== 'string') return { error: 'Email must be text.' };
    const email = normEmail(body.email);
    if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) {
      return { error: 'Enter a valid email.' };
    }
    profile.email = email;
  }
  if (!Object.keys(profile).length) return { error: sendError };
  return { profile };
}

async function handleUpdateProfile(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to edit your profile.' });
  const { profile, error } = parseProfile(await readBody(req));
  if (error) return sendJson(res, 400, { error });
  if (teamRoleOf(user) !== 'owner' && 'company' in profile) {
    return sendJson(res, 403, {
      error: 'Only the account owner can change the company name.',
    });
  }
  const updated = await store.updateUserProfile(user.id, profile);
  if (updated && !updated.duplicateEmail) await withAccount(updated);
  if (!updated) return sendJson(res, 404, { error: 'Account not found.' });
  console.log('[nautilus] profile updated:', updated.email);
  sendJson(res, 200, { ok: true, user: publicUser(updated) });
}

// Notification toggles. Customer and admin sets are separate fields
// on the same account; each endpoint can only write its own set, so
// turning off customer alerts never silences admin alerts.
function parseNotificationToggles(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Send usageEmail or failureEmail as true or false.' };
  }
  const fields = {};
  for (const key of ['usageEmail', 'failureEmail']) {
    if (!(key in body)) continue;
    if (typeof body[key] !== 'boolean') {
      return { error: key + ' must be true or false.' };
    }
    fields[key] = body[key];
  }
  if (!Object.keys(fields).length) {
    return { error: 'Send usageEmail or failureEmail as true or false.' };
  }
  return { fields };
}

async function handleUpdateNotifications(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to change notifications.' });
  const { fields, error } = parseNotificationToggles(await readBody(req));
  if (error) return sendJson(res, 400, { error });
  const updated = await store.updateNotificationSettings(user.id, fields);
  if (!updated) return sendJson(res, 404, { error: 'Account not found.' });
  console.log('[nautilus] notifications updated:', updated.email, fields);
  sendJson(res, 200, {
    ok: true,
    notifications: updated.notifications,
    user: publicUser(updated),
  });
}

async function handleAdminUpdateNotifications(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const { fields, error } = parseNotificationToggles(await readBody(req));
  if (error) return sendJson(res, 400, { error });
  const adminFields = {};
  if ('usageEmail' in fields) adminFields.adminUsageEmail = fields.usageEmail;
  if ('failureEmail' in fields) {
    adminFields.adminFailureEmail = fields.failureEmail;
  }
  const updated = await store.updateNotificationSettings(admin.id, adminFields);
  if (!updated) return sendJson(res, 404, { error: 'Account not found.' });
  console.log('[nautilus] admin notifications updated:', updated.email, fields);
  sendJson(res, 200, {
    ok: true,
    adminNotifications: updated.adminNotifications,
    user: publicUser(updated),
  });
}

async function handleDashboard(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to see your dashboard.' });
  const [usage, checks, pricing] = await Promise.all([
    usageFor(user),
    store.listChecks(user.id, 50),
    stripe.getPricing(store),
  ]);
  sendJson(res, 200, {
    ok: true,
    user: publicUser(user),
    usage,
    pricing,
    checks,
    checkerConfigured: checkerConfigured(),
    billingConfigured: stripe.billingConfigured(),
    webMatchConfigured: googleVision.googleVisionConfigured(),
    ...emailLib.publicEmailConfig(),
  });
}

// Dashboard verdict feedback: the account owner marks their own check
// correct or wrong (report an error), with an optional note. Stored
// for admin Customer feedback only. No email is sent to anyone.
const USER_FEEDBACK_LABELS = ['correct', 'wrong', 'clear'];

async function handleCheckFeedback(req, res, checkId) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to report feedback.' });
  const body = await readBody(req);
  const label = String(body.label || '').trim().toLowerCase();
  if (!USER_FEEDBACK_LABELS.includes(label)) {
    return sendJson(res, 400, { error: 'Label must be correct or wrong.' });
  }
  if (rateLimited('check-feedback|' + user.id, 60, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, {
      error: 'Feedback limit reached for this hour. Try again later.',
    });
  }
  const note = String(body.note || '').trim().slice(0, 2000);
  const check = await store.setUserCheckFeedback(user.id, checkId, {
    label, note,
  });
  if (!check) return sendJson(res, 404, { error: 'Check not found.' });
  console.log('[nautilus] user verdict feedback:', user.email,
    'check', check.id, label);
  sendJson(res, 200, { ok: true, check });
}

// Validate/normalize a base64 image payload. Returns {imageBase64, mimeType}
// or throws {status, error-ish message}.
function normalizeBase64Image(rawBase64, rawMime) {
  let imageBase64 = String(rawBase64 || '').replace(/\s/g, '');
  let mimeType = String(rawMime || 'image/jpeg').toLowerCase();
  const dataUrlMatch = imageBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/s);
  if (dataUrlMatch) { mimeType = dataUrlMatch[1].toLowerCase(); imageBase64 = dataUrlMatch[2]; }
  if (!imageBase64) {
    throw Object.assign(new Error('No image provided. Send imageUrl or imageBase64.'),
      { status: 400, code: 'no_image' });
  }
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mimeType)) {
    throw Object.assign(new Error('Use a JPEG, PNG, WebP, or GIF image.'),
      { status: 400, code: 'invalid_image_type' });
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) {
    throw Object.assign(new Error('imageBase64 is not valid base64.'),
      { status: 400, code: 'invalid_image' });
  }
  const approxBytes = Math.floor((imageBase64.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error('Image is too large. Keep it under about 8MB.'),
      { status: 413, code: 'image_too_large' });
  }
  return { imageBase64, mimeType };
}

const checkerConfigured = () => Boolean(process.env.OPENAI_API_KEY);

// Run the vision analyzer. Throws {status, code, message} on failure.
// OPENAI_BASE_URL exists so tests (and proxies) can point at a stub.
async function callChatJson({ apiKey, baseUrl, model, messages, maxCompletionTokens }) {
  // Speed knobs: low reasoning effort on gpt-5 family only (older models may
  // reject the parameter), plus an output cap so neither pass rambles.
  const optional = {};
  if (/^gpt-[5-9]/.test(String(model || ''))) optional.reasoning_effort = 'low';
  if (maxCompletionTokens) optional.max_completion_tokens = maxCompletionTokens;
  // Stringify each variant once and reuse the string on retry; the body
  // carries base64 images, so re-stringifying duplicates megabytes.
  const bodies = new Map();
  const send = (extra) => {
    const key = extra === optional ? 'with' : 'without';
    if (!bodies.has(key)) {
      bodies.set(key, JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        ...extra,
        messages,
      }));
    }
    return fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: bodies.get(key),
      // Bound the wait: an unbounded model call gets killed by the host
      // proxy first, which returns an HTML 502 the browser cannot parse,
      // so the user only sees a generic connection error.
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(75000) : undefined,
    });
  };
  let upstream;
  try {
    upstream = await send(optional);
    if (!upstream.ok && upstream.status === 400 && Object.keys(optional).length) {
      // If the model rejects a speed knob, retry once without them rather
      // than failing the check.
      const detail = await upstream.text().catch(() => '');
      if (/reasoning_effort|max_completion_tokens/.test(detail)) {
        console.error('[nautilus] model rejected speed params, retrying without:', detail.slice(0, 300));
        upstream = await send({});
      } else {
        console.error('[nautilus] OpenAI error', upstream.status, detail.slice(0, 500));
        throw Object.assign(new Error('The analysis service returned an error. Try again in a moment.'),
          { status: 502, code: 'analyzer_error' });
      }
    }
  } catch (err) {
    if (err && err.code === 'analyzer_error') throw err;
    console.error('[nautilus] OpenAI request failed:', err.message);
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw Object.assign(new Error(timedOut
      ? 'The check took too long and timed out. Tap Check this photo again.'
      : 'Could not reach the analysis service. Try again in a moment.'),
      { status: 502, code: timedOut ? 'analyzer_timeout' : 'analyzer_unreachable' });
  }
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    console.error('[nautilus] OpenAI error', upstream.status, detail.slice(0, 500));
    throw Object.assign(new Error('The analysis service returned an error. Try again in a moment.'),
      { status: 502, code: 'analyzer_error' });
  }
  const data = await upstream.json().catch(() => null);
  try {
    return JSON.parse(data.choices[0].message.content);
  } catch {
    throw Object.assign(new Error('The analysis came back unreadable. Try again.'),
      { status: 502, code: 'analyzer_error' });
  }
}

// Pass 2: zoomed quadrant crops, one focused text-audit call. Best-effort;
// any failure returns null and the pass 1 result stands.
async function runTextAuditPass({ apiKey, baseUrl, model, crops }) {
  const content = [{
    type: 'text',
    text: 'Four overlapping zoomed crops of one claim photo follow, in order: ' +
      crops.map((c, i) => 'crop ' + (i + 1) + ' ' + c.label).join(', ') +
      '. Audit the printed text in each crop and return the JSON object.',
  }];
  for (const crop of crops) {
    content.push({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,' + crop.base64, detail: 'high' },
    });
  }
  const audit = await callChatJson({
    apiKey, baseUrl, model, maxCompletionTokens: 900,
    messages: [
      { role: 'system', content: TEXT_AUDIT_PROMPT },
      { role: 'user', content },
    ],
  });
  const raw = Array.isArray(audit) ? audit : audit.textFindings;
  if (!Array.isArray(raw)) return null;
  return raw.map((f) => normalizeFinding(f)).filter(Boolean);
}

// Pass 3: provenance stamps. First the local reader (lib/c2pa.js) scans
// the original bytes on this server for C2PA/XMP/EXIF AI markers: free,
// unlimited, no rate limit. Only when it finds nothing does the OpenAI
// content provenance check run as backup, since it can also see
// SynthID-style watermarks that cannot be read locally, and its
// endpoint is rate limited. Best-effort either way: a detected signal
// means AI tools processed the file, but not_detected proves nothing
// (stamps can be stripped or never added), so it never lowers a
// verdict. Any error is ignored by the caller.
const PROVENANCE_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

// Provenance results are a pure function of the file bytes, so cache them
// by SHA-256 of the original: repeat checks of the same photo (retries,
// duplicate tickets) cost no upstream call. Bounded so the map itself
// never becomes a memory problem on the free tier.
const PROVENANCE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PROVENANCE_CACHE_MAX = 500;
const provenanceCache = new Map(); // sha256 hex -> { expiresAt, result }
// Set when upstream returns 429; provenance is skipped until this time
// instead of hammering a rate-limited endpoint on every check.
let provenanceCooldownUntil = 0;

function provenanceCacheGet(hash) {
  const entry = provenanceCache.get(hash);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    provenanceCache.delete(hash);
    return null;
  }
  // Refresh LRU position, and hand back a copy so callers cannot mutate
  // the cached object.
  provenanceCache.delete(hash);
  provenanceCache.set(hash, entry);
  return JSON.parse(JSON.stringify(entry.result));
}

function provenanceCacheSet(hash, result) {
  const now = Date.now();
  for (const [key, entry] of provenanceCache) {
    if (entry.expiresAt <= now) provenanceCache.delete(key);
  }
  provenanceCache.delete(hash);
  while (provenanceCache.size >= PROVENANCE_CACHE_MAX) {
    const oldest = provenanceCache.keys().next().value;
    if (oldest === undefined) break;
    provenanceCache.delete(oldest);
  }
  provenanceCache.set(hash, {
    expiresAt: now + PROVENANCE_CACHE_TTL_MS,
    result: JSON.parse(JSON.stringify(result)),
  });
}

// Retry-After may be a header (seconds or HTTP date) or only in the error
// body ("...please slow down and try again after 865.173 seconds.").
function parseRetryAfterSeconds(headerValue, bodyText) {
  if (headerValue) {
    const secs = Number(headerValue);
    if (Number.isFinite(secs) && secs > 0) return secs;
    const when = Date.parse(headerValue);
    if (Number.isFinite(when)) return Math.max(1, (when - Date.now()) / 1000);
  }
  const text = String(bodyText || '');
  const match = text.match(/try again after\s+([\d.]+)\s*seconds?/i) ||
    text.match(/retry[-_ ]?after["']?\s*[:=]\s*"?([\d.]+)/i);
  if (match) {
    const secs = Number(match[1]);
    if (Number.isFinite(secs) && secs > 0) return secs;
  }
  return null;
}

function provenanceField(entry, keys) {
  // Model/date may sit on the result entry or nested in its metadata.
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const obj = queue.shift();
    if (!obj || typeof obj !== 'object' || seen.has(obj)) continue;
    seen.add(obj);
    for (const key of keys) {
      const value = obj[key];
      if (value != null && String(value).trim()) return value;
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') queue.push(value);
    }
  }
  return null;
}

function provenanceOutcome(entry) {
  if (!entry || typeof entry !== 'object') return '';
  for (const key of ['outcome', 'status', 'result']) {
    const value = String(entry[key] || '').trim().toLowerCase();
    if (value === 'detected' || value === 'not_detected') return value;
  }
  // Some shapes nest one object per signal type, e.g. { c2pa: {...} }.
  for (const value of Object.values(entry)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = provenanceOutcome(value);
      if (nested) return nested;
    }
  }
  return '';
}

async function runProvenanceCheck({ apiKey, baseUrl, imageBuffer, mimeType }) {
  const image = imageBuffer;
  if (!image || !image.length) throw new Error('empty image');
  // Cache and cooldown are checked before building the upload body, so a
  // hit or a skip never copies the original bytes. Everything up to the
  // fetch await runs synchronously, which lets the caller drop its
  // reference to the original buffer as soon as this returns a promise.
  const hash = crypto.createHash('sha256').update(image).digest('hex');
  const cached = provenanceCacheGet(hash);
  if (cached) return cached;
  if (Date.now() < provenanceCooldownUntil) {
    console.error('[nautilus] provenance skipped, rate-limit cooldown until ' +
      new Date(provenanceCooldownUntil).toISOString());
    return null;
  }
  const ext = PROVENANCE_EXTENSIONS[mimeType] || 'jpg';
  const boundary = '----nautilus' + crypto.randomBytes(16).toString('hex');
  const head = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="photo.' + ext + '"\r\n' +
    'Content-Type: ' + (mimeType || 'image/jpeg') + '\r\n\r\n');
  const tail = Buffer.from('\r\n--' + boundary + '--\r\n');
  const upstream = await fetch(baseUrl + '/content_provenance_checks', {
    method: 'POST',
    headers: {
      'Content-Type': 'multipart/form-data; boundary=' + boundary,
      Authorization: 'Bearer ' + apiKey,
    },
    body: Buffer.concat([head, image, tail]),
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(10000) : undefined,
  });
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    if (upstream.status === 429) {
      // Rate limited: back off for the upstream retry window (default
      // 60s, capped at an hour) and skip provenance until then. This is
      // best-effort signal loss, never a failed check.
      const retrySecs = parseRetryAfterSeconds(
        upstream.headers && upstream.headers.get
          ? upstream.headers.get('retry-after') : null,
        detail);
      const cooldownSecs = Math.min(Math.max(retrySecs || 60, 1), 3600);
      provenanceCooldownUntil = Date.now() + cooldownSecs * 1000;
      console.error('[nautilus] provenance rate limited, cooling down ' +
        Math.round(cooldownSecs) + 's until ' +
        new Date(provenanceCooldownUntil).toISOString());
      return null;
    }
    throw new Error('provenance check returned ' + upstream.status + ': ' + detail.slice(0, 300));
  }
  const data = await upstream.json().catch(() => null);
  if (!data || typeof data !== 'object') throw new Error('provenance check returned unreadable JSON');
  const entries = Array.isArray(data.results) ? data.results : [data];
  const signals = [];
  for (const entry of entries) {
    if (provenanceOutcome(entry) !== 'detected') continue;
    const rawDate = provenanceField(entry, ['generated_at', 'generatedAt', 'created_at', 'createdAt']);
    let generatedAt = null;
    if (typeof rawDate === 'number' && Number.isFinite(rawDate)) {
      // Epoch seconds or milliseconds, depending on the payload.
      generatedAt = new Date(rawDate > 1e12 ? rawDate : rawDate * 1000).toISOString();
    } else if (rawDate) {
      generatedAt = String(rawDate).trim().slice(0, 60);
    }
    const model = provenanceField(entry, ['model']);
    signals.push({
      source: String(provenanceField(entry, ['type', 'source', 'signal']) || 'openai').slice(0, 60),
      outcome: 'detected',
      model: model ? String(model).trim().slice(0, 80) : null,
      generatedAt,
    });
  }
  const result = { checked: true, detected: signals.length > 0, signals };
  provenanceCacheSet(hash, result);
  return result;
}

// Merge the local stamp read with the OpenAI backup result. Local runs
// first and wins when it detects; the backup only runs when local found
// nothing, so at most one of them carries signals. When the backup was
// skipped or failed, the local result still stands as checked.
function combineProvenance(local, remote) {
  if (local && local.detected) return local;
  if (!remote) return local || null;
  return {
    ...remote,
    method: 'openai',
    c2paPresent: Boolean(local && local.c2paPresent),
    localChecked: true,
  };
}

// Plain-words evidence for a detected stamp, naming the tool when the
// stamp does. No jargon: agents read this in a ticket note.
function provenanceBullet(signal) {
  const s = signal || {};
  const provider = s.provider ? String(s.provider) : null;
  if (s.source === 'c2pa') {
    if (s.edited === true) {
      return 'AI stamp found in this file: its content credentials say AI tools edited it' +
        (provider ? ' (' + provider + ')' : '') + '.';
    }
    if (s.edited === false) {
      return 'AI stamp found in this file: its content credentials say AI tools made it' +
        (provider ? ' (' + provider + ')' : '') + '.';
    }
    return 'AI stamp found in this file: content credentials from ' +
      (provider || 'an AI tool') + ' say AI tools processed it.';
  }
  if (s.local) {
    return 'AI stamp found in this file: hidden file data names ' +
      (provider || 'an AI image tool') + ', an AI image tool.';
  }
  let bullet = 'AI stamp found in this file: OpenAI content credentials ' +
    'say OpenAI tools processed it.';
  if (s.model) bullet += ' Model: ' + s.model + '.';
  if (s.generatedAt) bullet += ' Generated: ' + s.generatedAt + '.';
  return bullet;
}

// A detected provenance signal overrides a real or uncertain verdict. In a
// claim-photo context that reads as AI-edited (a genuine base photo may
// still sit underneath); an already-flagged verdict keeps its label.
function applyProvenance(result, provenance) {
  if (!provenance) return result;
  result.provenance = provenance;
  if (!provenance.detected) return result;
  const bullet = provenanceBullet((provenance.signals || [])[0]);
  const existing = (Array.isArray(result.evidenceSignals) ? result.evidenceSignals : [])
    .map((e) => String(e || '').trim()).filter(Boolean)
    .filter((e) => !e.startsWith('AI stamp found in this file') &&
      !e.startsWith('OpenAI provenance signal detected'));
  result.evidenceSignals = [bullet, ...existing].slice(0, 4);
  result.riskScore = Math.max(Number(result.riskScore) || 0, 90);
  if (result.verdict === 'likely_real' || result.verdict === 'uncertain') {
    result.verdict = 'likely_ai_edited';
    result.summary = 'Likely AI-edited. ' + bullet;
    result.recommendedNextStep = 'Ask the customer for another photo of the item and packaging before deciding.';
    result.customerReply = 'Thanks for sending this over. Could you share one more clear photo of the item and its packaging so we can finish reviewing your claim?';
  }
  return result;
}

// ---------- photo source: reuse, web match, EXIF, screenshot ----------
// Local signals cover fingerprint matching against earlier Nautilus
// checks, camera metadata, and screenshot tells. Google Cloud Vision
// Web Detection adds the public-web copy check. Photo source answers a different
// question from the AI verdict (is this the customer's own photo?), so
// it never relabels a real photo as AI-made. Strong reuse raises the
// overall risk and changes the next step instead. Missing EXIF and
// camera EXIF never move the score: one proves nothing, the other can
// be copied.
const plainDate = (value) => {
  const date = new Date(value || '');
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleDateString('en-US',
    { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};
const normalizeClaimText = (value) => String(value || '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function finalizePhotoSource(local, context = {}, web = null) {
  if (!local) return null;
  const { fingerprint, ...source } = local;
  source.reuse = {
    checked: false,
    match: 'none',
    scope: null,
    matchCount: 0,
    firstSeenAt: null,
    previousCheckId: null,
    ticketId: '',
  };
  let riskFloor = 0;
  const bullets = [];

  if (context.reuse && context.accountOwnerId && fingerprint) {
    try {
      const found = await store.findPhotoReuse(fingerprint, {
        accountOwnerId: context.accountOwnerId,
        ticketId: context.ticketId || '',
      });
      source.reuse.checked = true;
      source.reuse.matchCount = found.matchCount || 0;
      const nowMs = Date.now();
      const scored = (found.matches || []).map((match) => {
        let relationship = match.sameAccount ? 'same_account' : 'other_account';
        let floor = 0;
        if (!match.sameAccount) {
          floor = match.match === 'exact' ? 88
            : match.match === 'near' ? 82 : 55;
        } else {
          const ageDays = match.createdAt
            ? (nowMs - new Date(match.createdAt).getTime()) / 86400000
            : Infinity;
          const differentTicket = Boolean(context.ticketId && match.ticketId &&
            String(context.ticketId) !== String(match.ticketId));
          const currentClaim = normalizeClaimText(context.claimContext);
          const previousClaim = normalizeClaimText(match.claimContext);
          const differentClaim = Boolean(currentClaim && previousClaim &&
            currentClaim !== previousClaim);
          if (!differentTicket && !differentClaim && ageDays <= 7) {
            relationship = 'same_account_recheck';
            floor = match.match === 'possible' ? 35 : 0;
          } else {
            floor = match.match === 'exact' ? 80
              : match.match === 'near' ? 74 : 50;
          }
        }
        return { ...match, relationship, floor };
      }).sort((a, b) => b.floor - a.floor);
      const best = scored[0] || null;
      if (best) {
        const sameDates = scored
          .filter((m) => m.sameAccount && m.createdAt)
          .map((m) => m.createdAt).sort();
        source.reuse = {
          checked: true,
          match: best.match,
          scope: best.relationship,
          matchCount: found.matchCount || scored.length,
          // Same-account detail only. Another account's check is never
          // identified by date, ticket, or id.
          firstSeenAt: best.sameAccount ? (sameDates[0] || best.createdAt) : null,
          previousCheckId: best.sameAccount ? best.previousCheckId : null,
          ticketId: best.sameAccount ? (best.ticketId || '') : '',
        };
        riskFloor = Math.max(riskFloor, best.floor);
        const seenWhen = best.sameAccount && source.reuse.firstSeenAt
          ? ' First checked ' + plainDate(source.reuse.firstSeenAt) + '.' : '';
        const seenTicket = best.sameAccount && best.ticketId
          ? ' on ticket #' + best.ticketId : '';
        let detail;
        if (best.relationship === 'other_account') {
          detail = best.match === 'exact'
            ? 'This exact photo has already been checked in an earlier Nautilus claim.'
            : best.match === 'near'
              ? 'This photo is a near match to one already checked in an earlier Nautilus claim, after resize or recompression.'
              : 'This photo may match one checked in an earlier Nautilus claim. Treat it as a prompt to verify, not a match.';
        } else if (best.relationship === 'same_account_recheck') {
          detail = 'This photo was already checked in your account recently' +
            seenTicket + '.' + seenWhen +
            ' It reads as a recheck of the same claim.';
        } else {
          detail = (best.match === 'exact'
            ? 'This exact photo was already checked in your account'
            : best.match === 'near'
              ? 'This photo is a near match to one already checked in your account'
              : 'This photo may match one already checked in your account') +
            seenTicket + '.' + seenWhen;
        }
        source.signals = [{
          code: best.match === 'possible' ? 'possible_reuse' : 'photo_reuse',
          severity: best.floor >= 74 ? 'high'
            : best.floor >= 50 ? 'medium' : 'info',
          label: best.match === 'possible'
            ? 'Possible earlier photo' : 'Photo seen before',
          detail,
        }, ...(source.signals || [])];
        if (best.floor >= 50) bullets.push(detail);
        if (best.match === 'exact' || best.match === 'near') {
          source.status = 'seen_before';
          source.label = 'Photo seen before';
          source.summary = detail +
            ' Ask for a fresh photo of the item before deciding.';
        } else if (source.status !== 'screenshot_likely') {
          source.status = 'possible_reuse';
          source.label = 'Possible earlier photo';
          source.summary = detail;
        }
      }
    } catch (err) {
      // Reuse is best effort: a lookup failure loses the signal, never
      // the check.
      console.error('[nautilus] photo reuse lookup failed, ignoring:', err.message);
    }
  }

  // Google web match. Full and partial matches are the evidence;
  // visually similar images never move the score. An unconfigured or
  // failed web check is stated plainly so "no match" is never implied
  // when Google was not actually asked.
  source.web = web && typeof web === 'object' ? web : {
    provider: 'google_cloud_vision', configured: false, checked: false,
    status: 'not_configured', reason: 'missing_api_key', match: 'none',
    fullMatchCount: 0, partialMatchCount: 0, pageMatchCount: 0,
    visuallySimilarCount: 0, matches: [], cached: false,
  };
  const webDomains = [...new Set((source.web.matches || [])
    .map((m) => m && m.domain).filter(Boolean))].slice(0, 3);
  const webWhere = webDomains.length
    ? ' Found on ' + webDomains.join(', ') + '.' : '';
  const reuseStrong = source.reuse &&
    (source.reuse.match === 'exact' || source.reuse.match === 'near') &&
    source.reuse.scope !== 'same_account_recheck';
  if (source.web.checked && source.web.match === 'full') {
    const detail = 'Google found a full match for this photo online.' +
      webWhere + ' It may be a copied photo, the customer\'s own post, ' +
      'or a store photo, so verify before deciding.';
    riskFloor = Math.max(riskFloor, 88);
    bullets.push(detail);
    source.signals = [{
      code: 'web_full_match', severity: 'high',
      label: 'Photo found online', detail,
    }, ...(source.signals || [])];
    if (!reuseStrong) {
      source.status = 'web_match';
      source.label = 'Photo found online';
      source.summary = detail +
        ' Ask for a fresh photo of the item before deciding.';
    } else {
      source.summary += ' ' + detail;
    }
  } else if (source.web.checked && source.web.match === 'partial') {
    const detail = 'Google found a partial match for this photo online.' +
      webWhere + ' It may be a cropped copy or a related photo, so ' +
      'verify before deciding.';
    riskFloor = Math.max(riskFloor, 68);
    bullets.push(detail);
    source.signals = [{
      code: 'web_partial_match', severity: 'medium',
      label: 'Partial match found online', detail,
    }, ...(source.signals || [])];
    if (!reuseStrong) {
      source.status = 'web_partial_match';
      source.label = 'Partial match found online';
      source.summary = detail +
        ' Ask for a fresh photo of the item before deciding.';
    } else {
      source.summary += ' ' + detail;
    }
  } else if (source.web.checked && source.web.match === 'page') {
    const detail = 'Google found web pages with a matching photo.' +
      webWhere + ' Treat it as a prompt to verify, not proof.';
    riskFloor = Math.max(riskFloor, 58);
    bullets.push(detail);
    source.signals = [{
      code: 'web_page_match', severity: 'medium',
      label: 'Photo may appear online', detail,
    }, ...(source.signals || [])];
    if (!reuseStrong) {
      source.status = 'possible_web_match';
      source.label = 'Photo may appear online';
      source.summary = detail +
        ' Ask for a fresh photo of the item before deciding.';
    } else {
      source.summary += ' ' + detail;
    }
  } else if (source.web.checked) {
    const detail = 'Google web search found no full or partial match. ' +
      'That does not prove the photo is original.';
    source.signals = [...(source.signals || []), {
      code: 'web_no_match', severity: 'info',
      label: 'No web match found', detail,
    }];
    if (!reuseStrong && source.status !== 'possible_reuse') {
      source.summary += ' ' + detail;
    }
  } else {
    const detail = source.web.status === 'not_configured' ||
        source.web.status === 'disabled'
      ? 'Web match check is not set up yet, so a photo copied from ' +
        'the web cannot be ruled out.'
      : 'Web match check could not run, so a photo copied from the ' +
        'web cannot be ruled out.';
    source.signals = [...(source.signals || []), {
      code: 'web_not_checked', severity: 'info',
      label: 'Web match not checked', detail,
    }];
    if (!reuseStrong && source.status !== 'possible_reuse') {
      source.summary += ' ' + detail;
    }
  }

  for (const signal of source.signals || []) {
    if (signal.code === 'screenshot_filename' ||
        signal.code === 'screenshot_dimensions') {
      riskFloor = Math.max(riskFloor, 45);
      bullets.push('This looks like a screenshot, not the original camera photo.');
    } else if (signal.code === 'future_capture_date') {
      riskFloor = Math.max(riskFloor, 55);
      bullets.push(signal.detail);
    } else if (signal.code === 'old_capture_date') {
      riskFloor = Math.max(riskFloor,
        source.metadata && source.metadata.capturedAgeDays > 365 ? 50 : 42);
      bullets.push(signal.detail);
    } else if (signal.code === 'editing_software') {
      riskFloor = Math.max(riskFloor, 40);
    }
  }
  source.riskFloor = riskFloor;
  source._bullets = [...new Set(bullets)];
  // The fingerprint rides along non-enumerably: callers can hand it to
  // addCheck for the reuse index, but it never serializes into a
  // response, an email, or result_json.
  Object.defineProperty(source, '_fingerprint', {
    value: fingerprint || null,
    enumerable: false,
  });
  return source;
}

function applyPhotoSource(result, source) {
  if (!source) {
    result.photoSource = { checked: false, status: 'unknown',
      label: 'Source unclear', summary: 'Photo source was not checked.',
      reuse: { checked: false, match: 'none', scope: null, matchCount: 0 },
      web: { provider: 'google_cloud_vision', configured: false,
        checked: false, status: 'unavailable', reason: 'upstream_error',
        match: 'none', fullMatchCount: 0, partialMatchCount: 0,
        pageMatchCount: 0, visuallySimilarCount: 0, matches: [],
        cached: false },
      screenshot: { likely: false, confidence: 'none', signals: [] },
      signals: [] };
    return result;
  }
  const bullets = source._bullets || [];
  delete source._bullets;
  result.photoSource = source;
  Object.defineProperty(result, '_photoFingerprint', {
    value: source._fingerprint || null,
    enumerable: false,
  });
  if (bullets.length) {
    const existing = (Array.isArray(result.evidenceSignals)
      ? result.evidenceSignals : [])
      .map((e) => String(e || '').trim()).filter(Boolean);
    const provenanceBullets = existing.filter((e) =>
      e.startsWith('AI stamp found in this file'));
    const rest = existing.filter((e) =>
      !e.startsWith('AI stamp found in this file') && !bullets.includes(e));
    result.evidenceSignals =
      [...provenanceBullets, ...bullets, ...rest].slice(0, 5);
  }
  if (source.riskFloor) {
    result.riskScore = Math.max(Number(result.riskScore) || 0, source.riskFloor);
  }
  const strongReuse = source.reuse &&
    (source.reuse.match === 'exact' || source.reuse.match === 'near') &&
    source.reuse.scope !== 'same_account_recheck';
  const strongWeb = source.web && source.web.checked &&
    ['full', 'partial', 'page'].includes(source.web.match);
  if (strongReuse || strongWeb) {
    result.summary = strongReuse
      ? 'Photo seen before. ' + source.summary
      : source.summary;
    result.recommendedNextStep =
      'Ask the customer for a fresh photo of the item and packaging, ' +
      'taken now, before deciding. Do not accuse them based on this alone.';
    result.customerReply =
      'Thanks for sending this over. Could you share one fresh photo of ' +
      'the item and its packaging, taken today, so we can finish ' +
      'reviewing your claim?';
  } else if (source.screenshot && source.screenshot.likely &&
      (result.verdict === 'likely_real' || result.verdict === 'uncertain')) {
    result.recommendedNextStep =
      'Ask the customer for the original photo file, not a screenshot, ' +
      'if this claim needs proof.';
  }
  return result;
}

async function runAnalysis({ imageBase64, mimeType, claimContext,
    photoSourceContext }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw Object.assign(
      new Error('The checker is not configured yet (missing OPENAI_API_KEY on the server).'),
      { status: 503, code: 'checker_not_configured' });
  }
  const model = process.env.OPENAI_MODEL || 'gpt-6.2-sol';
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');

  // Provenance gets the ORIGINAL bytes: downscaling and re-encoding strip
  // the C2PA metadata it looks for, so the prepared copy would blind it.
  // Local stamp reader first, synchronously, on this server: free and
  // unlimited. The OpenAI backup only runs when local finds nothing, so
  // stamped photos never touch its rate limit. When it does run, start
  // it now so it overlaps downscaling and cropping; it hashes the
  // buffer and builds its upload body synchronously, then we drop our
  // reference. Model passes below use only the downscaled copy.
  let originalBuffer = Buffer.from(String(imageBase64 || ''), 'base64');
  const localProvenance = readLocalProvenance(originalBuffer);
  const provenancePass = localProvenance.detected
    ? Promise.resolve(null)
    : runProvenanceCheck({
      apiKey, baseUrl, imageBuffer: originalBuffer, mimeType,
    });
  // Photo source also needs the original bytes: EXIF, dimensions, and
  // the exact-file fingerprint all describe the file as submitted, not
  // the downscaled copy the model sees. The Google web-match pass runs
  // beside it on a metadata-stripped copy (see lib/google-vision.js).
  // It is best effort and never fails the check. Photo source is not
  // plan-gated yet, so demo, dashboard, API, Gorgias, and training all
  // get the web check when the key is configured.
  const sourceContext = photoSourceContext || {};
  const webPass = sourceContext.web === false
    ? Promise.resolve(null)
    : googleVision.checkGoogleWebDetection(originalBuffer);
  const photoSourcePass = Promise.all([
    analyzePhotoSource(originalBuffer, {
      filename: sourceContext.filename || '',
    }),
    webPass,
  ]).then(([local, web]) => finalizePhotoSource(local, {
    ...sourceContext,
    claimContext,
  }, web));
  // Best-effort passes: swallow here so a rejection landing before
  // Promise.allSettled below can never crash the process.
  provenancePass.catch(() => {});
  photoSourcePass.catch(() => {});
  originalBuffer = null;

  // Memory: downscale once (max 1600px, JPEG q85) and run both model
  // passes from that single buffer/base64 pair. If sharp fails, fall back
  // to the original bytes so the check still runs.
  let prepared;
  try {
    prepared = await prepareImage(imageBase64);
  } catch (err) {
    console.error('[nautilus] image prepare failed, using original:', err.message);
    prepared = {
      buffer: Buffer.from(String(imageBase64 || ''), 'base64'),
      base64: imageBase64,
      mimeType,
      width: null,
      height: null,
    };
  }
  imageBase64 = null;
  const imageDataUrl = 'data:' + prepared.mimeType + ';base64,' + prepared.base64;

  // Pass 1: full image. Pass 2: zoomed quadrant text audit. Pass 3
  // (provenance) is already running above. All three settle together.
  let crops = null;
  let cropError = null;
  try {
    crops = await makeQuadrantCrops(prepared.buffer, prepared.width, prepared.height);
  } catch (err) {
    cropError = err;
  }

  const pass1 = callChatJson({
    apiKey, baseUrl, model, maxCompletionTokens: 1200,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Claim context from the customer: ' + (claimContext || '(none provided)') + '\nAnalyze this claim photo evidence-first and return the JSON object.' },
          { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } },
        ],
      },
    ],
  });
  const pass2 = crops
    ? runTextAuditPass({ apiKey, baseUrl, model, crops })
    : Promise.reject(cropError || new Error('cropping failed'));
  const [pass1Settled, pass2Settled, provenanceSettled, photoSourceSettled] =
    await Promise.allSettled([pass1, pass2, provenancePass, photoSourcePass]);

  const auditFindings = pass2Settled.status === 'fulfilled' ? pass2Settled.value : null;
  if (pass2Settled.status === 'rejected') {
    console.error('[nautilus] text audit pass failed, using pass 1 only:', pass2Settled.reason && pass2Settled.reason.message);
  }
  // Provenance is best-effort: an error or unsupported file type changes
  // nothing and never fails the check. Local detection stands even if
  // the backup was skipped, rate limited, or failed.
  const provenance = combineProvenance(
    localProvenance,
    provenanceSettled.status === 'fulfilled' ? provenanceSettled.value : null);
  if (provenanceSettled.status === 'rejected') {
    console.error('[nautilus] provenance check failed, ignoring:', provenanceSettled.reason && provenanceSettled.reason.message);
  }
  const photoSource = photoSourceSettled.status === 'fulfilled'
    ? photoSourceSettled.value : null;
  if (photoSourceSettled.status === 'rejected') {
    console.error('[nautilus] photo source check failed, ignoring:',
      photoSourceSettled.reason && photoSourceSettled.reason.message);
  }

  if (pass1Settled.status === 'rejected') {
    // Pass 1 died. Garbled or mirrored text from the zoom audit, or a
    // detected provenance signal, is enough alone for an edited verdict;
    // otherwise surface the error.
    const badText = auditFindings && badTextFindings(auditFindings).length;
    // Photo-source reuse alone does not synthesize a verdict here: a
    // checker failure stays a failure (no usage, no Gorgias note), and
    // the reuse signal lands on the next successful check.
    if (badText || (provenance && provenance.detected)) {
      console.error('[nautilus] pass 1 failed, synthesizing verdict from other signals:', pass1Settled.reason && pass1Settled.reason.message);
      const synthesized = {
        verdict: 'uncertain',
        riskScore: 0,
        summary: '',
        textFindings: [],
        claimRegion: '',
        evidenceSignals: [],
        areasToZoom: [],
        recommendedNextStep: 'Ask the customer for another photo of the item and packaging before deciding.',
        customerReply: 'Thanks for sending this over. Could you share one more clear photo of the item and its packaging so we can finish reviewing your claim?',
      };
      const merged = auditFindings
        ? mergeTextAudit(synthesized, auditFindings)
        : applyTextGuardrail(synthesized);
      return applyPhotoSource(applyProvenance(merged, provenance), photoSource);
    }
    throw pass1Settled.reason;
  }

  const result = pass1Settled.value;
  if (!['likely_real', 'likely_ai_generated', 'likely_ai_edited', 'uncertain'].includes(result.verdict)) {
    result.verdict = 'uncertain';
  }
  const merged = auditFindings ? mergeTextAudit(result, auditFindings) : applyTextGuardrail(result);
  return applyPhotoSource(applyProvenance(merged, provenance), photoSource);
}

async function handleAnalyze(req, res) {
  const body = await readBody(req);
  const user = await currentUser(req);
  const email = user ? user.email : normEmail(body.email);
  if (!user && (!EMAIL_RE.test(email) || !(await store.isUnlocked(email)))) {
    return sendJson(res, 403, { error: 'Enter your email to unlock the demo before checking a photo.' });
  }
  if (user) {
    const usage = await usageFor(user);
    if (usage.remaining <= 0) {
      queueUsageNotification(accountOf(user), usage, accountOrigin(req));
      return sendJson(res, 429, {
        error: 'You have used all ' + usage.limit + ' checks on your ' + usage.plan +
          ' plan this month. Your limit resets next month; contact us to move up a plan sooner.',
        usage,
      });
    }
  }
  let image;
  try {
    image = normalizeBase64Image(body.imageBase64, body.mimeType);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
  body.imageBase64 = null; // free the duplicate multi-MB string
  let demoCap = null;
  if (!user) {
    try {
      demoCap = await demoCapBlock(email, clientIp(req));
    } catch (err) {
      // Fail closed: without the persisted cap the demo could spend
      // OpenAI credit uncapped, so no check runs on a store error.
      console.error('[nautilus] demo cap check failed:', err.message);
      return sendJson(res, 503, {
        error: 'The demo is unavailable right now. ' +
          'Sign up free for 20 checks a month, or try again in a few minutes.',
        code: 'demo_unavailable',
      });
    }
    if (demoCap.block === 'personal') {
      return sendJson(res, 429, {
        error: 'You have used your ' + DEMO_DAILY_LIMIT + ' free demo checks for today. ' +
          'Sign up free for 20 checks a month, or try again tomorrow.',
        code: 'demo_limit_reached',
        demo: demoCap,
      });
    }
    if (demoCap.block === 'global') {
      return sendJson(res, 429, {
        error: 'The free demo has hit its limit for today. ' +
          'Sign up free for 20 checks a month, or try again tomorrow.',
        code: 'demo_global_limit_reached',
        demo: demoCap,
      });
    }
  }
  const claimContext = String(body.claimContext || '').slice(0, 500);
  let result;
  try {
    result = await runAnalysis({
      ...image,
      claimContext,
      photoSourceContext: {
        // Demo checks get EXIF/screenshot and web-match signals only.
        // They are never matched against, or added to, the reuse index.
        reuse: Boolean(user),
        accountOwnerId: user ? accountOf(user).id : null,
        filename: String(body.fileName || body.filename || '').slice(0, 200),
      },
    });
  } catch (err) {
    if (user && isAlertableFailure(err)) {
      queueFailureNotification({
        user, source: 'dashboard', code: err.code,
        appUrl: accountOrigin(req),
      });
    }
    const message = err.code === 'checker_not_configured'
      ? 'The demo checker is not configured yet (missing OPENAI_API_KEY on the server).'
      : err.message;
    return sendJson(res, err.status || 502,
      demoCap ? { error: message, demo: demoCap } : { error: message });
  }
  console.log('[nautilus] analyze:', email, result.verdict, result.riskScore);
  const check = await store.addCheck({
    userId: user ? user.id : null,
    email,
    verdict: result.verdict,
    risk: Number.isFinite(result.riskScore) ? Math.round(result.riskScore) : null,
    claimContext,
    result,
    source: user ? 'dashboard' : 'demo',
    photoFingerprint: user ? result._photoFingerprint : null,
    accountOwnerId: user ? accountOf(user).id : null,
  });
  const payload = { ok: true, result, check };
  if (demoCap) payload.demo = demoCap;
  if (user) {
    payload.usage = await usageFor(user);
    queueUsageNotification(accountOf(user), payload.usage, accountOrigin(req));
  } else {
    // Anonymous demo only: email the verdict and a free signup nudge.
    // Queue it so SMTP latency never delays the on-screen verdict.
    // The recipient cap is separate from the demo check cap.
    let block;
    try {
      block = (await demoEmailCapBlock(email)).block;
    } catch (err) {
      // Skip the email rather than send it uncapped; the verdict
      // above already reached the visitor on screen.
      console.error('[nautilus] demo email cap check failed:', err.message);
      block = 'error';
    }
    if (block) {
      payload.demoEmail = {
        queued: false, sent: false, rateLimited: block !== 'error',
        configured: emailService.configured,
      };
      recordEmailLog({
        template: 'demoResult',
        recipient: email,
        subject: 'Your Nautilus demo result',
        provider: emailService.provider,
        status: 'skipped',
        error: block === 'global'
          ? 'Demo email global daily limit reached.'
          : block === 'error'
            ? 'Demo email cap check failed.'
            : 'Demo email daily limit reached for this recipient.',
      }).catch(() => {});
    } else {
      payload.demoEmail = {
        queued: true, sent: false, rateLimited: false,
        configured: emailService.configured,
      };
      sendTemplateEmail('demoResult', email, {
        verdict: result.verdict,
        riskScore: result.riskScore,
        summary: result.summary,
        evidenceSignals: result.evidenceSignals,
        claimContext,
        recommendedNextStep: result.recommendedNextStep,
        appUrl: accountOrigin(req),
      }).catch((err) => {
        console.error('[nautilus] demo email failed:', err.message);
      });
    }
  }
  sendJson(res, 200, payload);
}

// ---------- team seats ----------
const TEAM_INVITE_DAYS = 7;

function publicTeamMember(member) {
  return {
    id: member.id,
    name: member.name || '',
    email: member.email,
    role: teamRoleOf(member),
    emailVerified: Boolean(member.emailVerified),
    isSuspended: Boolean(member.isSuspended),
    createdAt: member.createdAt,
  };
}

function publicTeamInvite(invite) {
  return {
    id: invite.id,
    email: invite.email,
    role: invite.role,
    expiresAt: invite.expiresAt,
    createdAt: invite.createdAt,
  };
}

async function teamPayload(user) {
  const account = accountOf(user);
  const team = await store.listTeam(account.id);
  const seatsUsed = team.members.length + team.invites.length;
  return {
    ok: true,
    role: teamRoleOf(user),
    canManage: canManageTeam(user),
    seatLimit: seatLimitFor(account.plan),
    seatsUsed,
    plan: account.plan,
    company: account.company || '',
    members: team.members.map(publicTeamMember),
    // Pending invite emails are manager-only information.
    invites: canManageTeam(user) ? team.invites.map(publicTeamInvite) : [],
  };
}

async function handleGetTeam(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to see your team.' });
  sendJson(res, 200, await teamPayload(user));
}

async function sendTeamInviteEmail(req, user, invite, token) {
  const account = accountOf(user);
  const inviteUrl = accountOrigin(req) + '/accept-invite?token=' +
    encodeURIComponent(token);
  const result = await sendTemplateEmail('teamInvite', invite.email, {
    inviterName: user.name || '',
    company: account.company || '',
    role: invite.role,
    inviteUrl,
  });
  return { inviteUrl, emailSent: Boolean(result.ok) };
}

async function handleCreateTeamInvite(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to invite your team.' });
  if (!canManageTeam(user)) {
    return sendJson(res, 403, {
      error: 'Only the owner and team admins can invite people.',
    });
  }
  const body = await readBody(req);
  const email = normEmail(body.email);
  const role = String(body.role || 'member').toLowerCase();
  if (!EMAIL_RE.test(email)) {
    return sendJson(res, 400, { error: 'Enter a valid work email.' });
  }
  if (role !== 'admin' && role !== 'member') {
    return sendJson(res, 400, { error: 'Role must be admin or member.' });
  }
  if (rateLimited('team-invite|' + user.id, 30, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, {
      error: 'Too many invites. Try again in a bit.',
    });
  }
  const account = accountOf(user);
  const team = await store.listTeam(account.id);
  if (team.members.some((m) => normEmail(m.email) === email)) {
    return sendJson(res, 409, { error: 'That person is already on your team.' });
  }
  const existing = await store.getUserByEmail(email);
  if (existing && existing.teamOwnerId &&
      String(existing.teamOwnerId) !== String(account.id)) {
    return sendJson(res, 409, {
      error: 'That email already has a seat on another team. ' +
        'They need to leave that team first.',
    });
  }
  const alreadyPending = team.invites.some(
    (i) => normEmail(i.email) === email);
  const seatsUsed = team.members.length + team.invites.length;
  if (!alreadyPending && seatsUsed >= seatLimitFor(account.plan)) {
    return sendJson(res, 409, {
      error: 'Your ' + account.plan + ' plan includes ' +
        seatLimitFor(account.plan) + ' seats and they are all in use. ' +
        'Remove someone, revoke a pending invite, or move up a plan.',
      code: 'seat_limit_reached',
    });
  }
  const token = auth.newSessionToken();
  const invite = await store.createTeamInvite({
    ownerId: account.id,
    email,
    role,
    tokenHash: auth.hashToken(token),
    invitedById: user.id,
    expiresAt: new Date(Date.now() + TEAM_INVITE_DAYS * 24 * 60 * 60 * 1000),
  });
  const sent = await sendTeamInviteEmail(req, user, invite, token);
  console.log('[nautilus] team invite:', account.email, '->', email, role);
  sendJson(res, 201, {
    ok: true,
    invite: publicTeamInvite(invite),
    inviteUrl: sent.inviteUrl,
    emailSent: sent.emailSent,
    team: await teamPayload(user),
  });
}

async function handleResendTeamInvite(req, res, inviteId) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to invite your team.' });
  if (!canManageTeam(user)) {
    return sendJson(res, 403, {
      error: 'Only the owner and team admins can invite people.',
    });
  }
  await readBody(req).catch(() => ({}));
  const token = auth.newSessionToken();
  const invite = await store.refreshTeamInvite(
    accountOf(user).id, inviteId, auth.hashToken(token),
    new Date(Date.now() + TEAM_INVITE_DAYS * 24 * 60 * 60 * 1000));
  if (!invite) return sendJson(res, 404, { error: 'Invite not found.' });
  const sent = await sendTeamInviteEmail(req, user, invite, token);
  sendJson(res, 200, {
    ok: true,
    invite: publicTeamInvite(invite),
    inviteUrl: sent.inviteUrl,
    emailSent: sent.emailSent,
    team: await teamPayload(user),
  });
}

async function handleDeleteTeamInvite(req, res, inviteId) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage your team.' });
  if (!canManageTeam(user)) {
    return sendJson(res, 403, {
      error: 'Only the owner and team admins can manage invites.',
    });
  }
  const invite = await store.deleteTeamInvite(accountOf(user).id, inviteId);
  if (!invite) return sendJson(res, 404, { error: 'Invite not found.' });
  console.log('[nautilus] team invite revoked:', accountOf(user).email,
    '->', invite.email);
  sendJson(res, 200, { ok: true, team: await teamPayload(user) });
}

async function handleTeamMemberRole(req, res, memberId) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage your team.' });
  if (teamRoleOf(user) !== 'owner') {
    return sendJson(res, 403, {
      error: 'Only the account owner can change team roles.',
    });
  }
  const body = await readBody(req);
  const role = String(body.role || '').toLowerCase();
  if (role !== 'admin' && role !== 'member') {
    return sendJson(res, 400, { error: 'Role must be admin or member.' });
  }
  const member = await store.updateTeamMemberRole(user.id, memberId, role);
  if (!member) return sendJson(res, 404, { error: 'Team member not found.' });
  console.log('[nautilus] team role:', user.email, member.email, role);
  sendJson(res, 200, { ok: true, team: await teamPayload(user) });
}

async function handleRemoveTeamMember(req, res, memberId) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage your team.' });
  if (!canManageTeam(user)) {
    return sendJson(res, 403, {
      error: 'Only the owner and team admins can remove people.',
    });
  }
  await readBody(req).catch(() => ({}));
  const account = accountOf(user);
  const team = await store.listTeam(account.id);
  const target = team.members.find(
    (m) => String(m.id) === String(memberId));
  if (!target || teamRoleOf(target) === 'owner') {
    return sendJson(res, 404, { error: 'Team member not found.' });
  }
  if (String(target.id) === String(user.id)) {
    return sendJson(res, 400, {
      error: 'Use Leave team to remove your own seat.',
    });
  }
  if (teamRoleOf(user) === 'admin' && teamRoleOf(target) === 'admin') {
    return sendJson(res, 403, {
      error: 'Team admins can remove members. Only the owner can ' +
        'remove another admin.',
    });
  }
  const removed = await store.detachTeamMember(account.id, target.id);
  if (!removed) return sendJson(res, 404, { error: 'Team member not found.' });
  console.log('[nautilus] team seat removed:', account.email,
    '->', removed.email);
  sendJson(res, 200, { ok: true, team: await teamPayload(user) });
}

async function handleLeaveTeam(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to leave a team.' });
  await readBody(req).catch(() => ({}));
  if (teamRoleOf(user) === 'owner') {
    return sendJson(res, 400, {
      error: 'You own this account, so there is no team to leave.',
    });
  }
  const detached = await store.detachTeamMember(user.teamOwnerId, user.id);
  if (!detached) return sendJson(res, 404, { error: 'Seat not found.' });
  await withAccount(detached);
  console.log('[nautilus] team seat left:', detached.email);
  sendJson(res, 200, { ok: true, user: publicUser(detached) });
}

async function handleTeamInvitePreview(req, res, url) {
  const token = String(url.searchParams.get('token') || '');
  if (!token) return sendJson(res, 400, { error: 'This invite link is incomplete.' });
  const invite = await store.getTeamInviteByTokenHash(auth.hashToken(token));
  if (!invite || !invite.owner) {
    return sendJson(res, 404, { error: 'This invite link is not valid.' });
  }
  const existing = await store.getUserByEmail(invite.email);
  const me = await currentUser(req);
  sendJson(res, 200, {
    ok: true,
    invite: {
      email: invite.email,
      role: invite.role,
      company: invite.owner.company,
      ownerName: invite.owner.name,
      expiresAt: invite.expiresAt,
      expired: invite.expired,
      accepted: Boolean(invite.acceptedAt),
      accountExists: Boolean(existing),
      signedInAsInvitee: Boolean(me &&
        normEmail(me.email) === normEmail(invite.email)),
    },
  });
}

async function handleAcceptTeamInvite(req, res) {
  const body = await readBody(req);
  const token = String(body.token || '');
  if (!token) return sendJson(res, 400, { error: 'This invite link is incomplete.' });
  if (rateLimited('team-accept|' + clientIp(req), LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, {
      error: 'Too many attempts. Try again in a few minutes.',
    });
  }
  const invite = await store.getTeamInviteByTokenHash(auth.hashToken(token));
  if (!invite || !invite.owner || invite.acceptedAt || invite.expired) {
    return sendJson(res, 400, {
      error: 'This invite link is invalid, expired, or already used. ' +
        'Ask for a fresh invite.',
    });
  }
  const me = await currentUser(req);
  const existing = await store.getUserByEmail(invite.email);

  if (me) {
    if (normEmail(me.email) !== normEmail(invite.email)) {
      return sendJson(res, 409, {
        error: 'This invite is for ' + invite.email + '. Log out and ' +
          'accept it with that email.',
      });
    }
    if (me.teamOwnerId) {
      return sendJson(res, 409, {
        error: String(me.teamOwnerId) === String(invite.ownerId)
          ? 'You are already on this team.'
          : 'You already have a seat on another team. Leave that team first.',
      });
    }
    const ownTeam = await store.listTeam(me.id);
    if (ownTeam.members.length > 1 || ownTeam.invites.length) {
      return sendJson(res, 409, {
        error: 'Your account already has its own team. Remove your ' +
          'seats and pending invites before joining another team.',
      });
    }
    const paid = (['starter', 'growth'].includes(me.plan) &&
      ['active', 'trialing', 'past_due'].includes(me.subscriptionStatus)) ||
      (me.plan === 'scale' && me.scaleStatus === 'active');
    if (paid) {
      return sendJson(res, 409, {
        error: 'Your account has its own paid plan. Cancel it before ' +
          'joining another team, so you are not billed twice.',
      });
    }
    const joined = await store.acceptTeamInvite(auth.hashToken(token), me.id);
    if (!joined) {
      return sendJson(res, 400, { error: 'This invite is no longer valid.' });
    }
    await withAccount(joined.user);
    console.log('[nautilus] team invite accepted:', joined.user.email,
      '->', invite.owner.email);
    return sendJson(res, 200, { ok: true, user: publicUser(joined.user) });
  }

  if (existing) {
    return sendJson(res, 409, {
      error: 'An account with that email already exists. Log in first, ' +
        'then open the invite link again.',
      code: 'login_first',
    });
  }
  const name = String(body.name || '').trim().slice(0, 120);
  const password = String(body.password || '');
  if (!name) return sendJson(res, 400, { error: 'Enter your name.' });
  if (password.length < 8) {
    return sendJson(res, 400, {
      error: 'Use a password of at least 8 characters.',
    });
  }
  if (password.length > 128) {
    return sendJson(res, 400, { error: 'That password is too long.' });
  }
  const created = await store.createUser({
    email: invite.email,
    passwordHash: await auth.hashPassword(password),
    name,
    company: invite.owner.company || '',
    teamOwnerId: invite.ownerId,
    teamRole: invite.role,
    // The invite link proves control of the inbox.
    emailVerifiedAt: new Date(),
  });
  if (!created) {
    return sendJson(res, 409, {
      error: 'An account with that email already exists. Log in instead.',
    });
  }
  const joined = await store.acceptTeamInvite(auth.hashToken(token), created.id);
  if (!joined) {
    return sendJson(res, 400, { error: 'This invite is no longer valid.' });
  }
  console.log('[nautilus] team invite accepted (new account):',
    joined.user.email, '->', invite.owner.email);
  return startSession(req, res, joined.user, 201);
}

// ---------- API keys + public API (incl. Gorgias) ----------
const API_KEY_LIMIT = 5;
const API_RATE_LIMIT = 300; // per key per hour, on top of the plan limit

async function handleListKeys(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage API keys.' });
  if (!requireIntegrationAccess(res, user)) return;
  sendJson(res, 200, { ok: true, keys: await store.listApiKeys(accountOf(user).id), limit: API_KEY_LIMIT });
}

async function handleCreateKey(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage API keys.' });
  if (!requireIntegrationAccess(res, user)) return;
  const body = await readBody(req);
  const name = String(body.name || 'API key').trim().slice(0, 60) || 'API key';
  if (rateLimited('keys|' + user.id, 20, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many key creations. Try again in a few minutes.' });
  }
  const rawKey = 'naut_live_' + crypto.randomBytes(24).toString('base64url');
  const record = await store.createApiKey(accountOf(user).id, {
    name,
    keyHash: auth.hashToken(rawKey),
    keyPrefix: rawKey.slice(0, 14),
    last4: rawKey.slice(-4),
  });
  if (!record) {
    return sendJson(res, 409, {
      error: 'You already have ' + API_KEY_LIMIT + ' active API keys. Revoke one before creating another.',
    });
  }
  console.log('[nautilus] api key created:', user.email, record.prefix + '…' + record.last4);
  // The full key is returned exactly once; only its hash is stored.
  sendJson(res, 201, { ok: true, key: rawKey, apiKey: record });
}

async function handleRevokeKey(req, res, keyId) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage API keys.' });
  if (teamRoleOf(user) === 'member') {
    return sendJson(res, 403, {
      error: 'Team members cannot manage API keys. Ask an owner or admin.',
    });
  }
  await readBody(req).catch(() => ({}));
  const record = await store.revokeApiKey(accountOf(user).id, keyId);
  if (!record) return sendJson(res, 404, { error: 'API key not found or already revoked.' });
  console.log('[nautilus] api key revoked:', user.email, record.prefix + '…' + record.last4);
  sendJson(res, 200, { ok: true, apiKey: record });
}

// Bearer-key auth for /api/v1/*. Sends the error response itself on failure.
async function apiKeyUser(req, res) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    sendJson(res, 401, { error: 'Send your API key as: Authorization: Bearer naut_live_…', code: 'missing_api_key' });
    return null;
  }
  const found = await store.getApiKeyUser(auth.hashToken(match[1]));
  if (!found) {
    sendJson(res, 401, { error: 'That API key is invalid or has been revoked.', code: 'invalid_api_key' });
    return null;
  }
  if (found.user.isSuspended) {
    sendJson(res, 403, { error: 'This account is suspended. Contact support to restore access.', code: 'account_suspended' });
    return null;
  }
  if (!hasIntegrationAccess(found.user)) {
    sendJson(res, 403, { error: INTEGRATION_UPGRADE_ERROR, code: 'upgrade_required' });
    return null;
  }
  if (rateLimited('api|' + found.apiKey.id, API_RATE_LIMIT, ANALYZE_WINDOW_MS)) {
    sendJson(res, 429, { error: 'API rate limit reached for this key. Try again later.', code: 'rate_limited' });
    return null;
  }
  return found;
}

const VERDICT_LABELS = {
  likely_real: 'Likely real',
  likely_ai_generated: 'Likely AI-generated',
  likely_ai_edited: 'Likely AI-edited',
  uncertain: 'Uncertain',
};

// Agents scan notes in seconds, so keep only the strongest signals.
// Normal/rotated text is context, not evidence, and generic label
// observations ("brand name on packaging") only dilute the real tells.
const WEAK_EVIDENCE = /\b(brand name|product (name|description)|packaging|label text|text (is|appears|looks) (clear|normal|readable)|no (visible )?signs? of|consistent with (a )?real)\b/i;
function evidenceStrength(text) {
  const s = String(text || '');
  if (/ai stamp found in this file|provenance signal detected/i.test(s)) return 100;
  if (/exact photo has already|exact photo was already|near match to one/i.test(s)) return 95;
  if (/google found a full match/i.test(s)) return 94;
  if (/google found a partial match|google found web pages/i.test(s)) return 82;
  if (/garbled|mirrored|nonsense text|reversed (text|letters)/i.test(s)) return 90;
  if (/screenshot|camera data dates/i.test(s)) return 65;
  if (/distorted|melted|warped|unnatural|inconsistent|impossible|duplicated|merged/i.test(s)) return 70;
  if (/unreadable/i.test(s)) return 40;
  return 50;
}
function cleanEvidence(result) {
  const candidates = [];
  for (const raw of Array.isArray(result.evidenceSignals) ? result.evidenceSignals : []) {
    const text = String(raw || '').trim().slice(0, 220);
    if (text && !WEAK_EVIDENCE.test(text)) candidates.push(text);
  }
  for (const t of Array.isArray(result.textFindings) ? result.textFindings : []) {
    const orientation = String((t && t.orientation) || '').toLowerCase();
    if (!['garbled', 'mirrored'].includes(orientation)) continue;
    const where = String(t.location || 'in the photo').trim();
    const read = String(t.text || '').trim().slice(0, 60);
    candidates.push(
      (orientation === 'mirrored' ? 'Mirrored' : 'Garbled') + ' text ' + where +
      (read && read.toLowerCase() !== 'unreadable' ? ': "' + read + '"' : '') + '.');
  }
  const seen = new Set();
  return candidates
    .map((text, i) => ({ text, i, score: evidenceStrength(text) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .filter(({ text }) => {
      const key = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3)
    .map(({ text }) => text);
}

// Shape an analyzer result for API/Gorgias consumers: flat fields that map
// cleanly onto an internal note + tag in a helpdesk.
function apiCheckResponse(result, { check, usage, ticketId, source }) {
  const risk = Number.isFinite(result.riskScore)
    ? Math.max(0, Math.min(100, Math.round(result.riskScore))) : null;
  const evidence = cleanEvidence(result);
  // Qualitative, derived from how far the risk score sits from the middle.
  const confidence = result.verdict === 'uncertain' || risk == null ? 'low'
    : (risk >= 80 || risk <= 20) ? 'high'
    : (risk >= 60 || risk <= 40) ? 'medium' : 'low';
  const tag = 'nautilus-' + String(result.verdict || 'uncertain').replace(/_/g, '-');
  const noteLines = [
    'Nautilus: ' + (VERDICT_LABELS[result.verdict] || 'Uncertain') +
      (risk == null ? '' : ' · risk ' + risk + '/100'),
  ];
  if (result.photoSource &&
      ['seen_before', 'possible_reuse', 'screenshot_likely', 'web_match',
        'web_partial_match', 'possible_web_match']
        .includes(result.photoSource.status)) {
    noteLines.push('Photo source: ' + result.photoSource.label + '.');
    const webMatches = result.photoSource.web &&
      Array.isArray(result.photoSource.web.matches)
      ? result.photoSource.web.matches.slice(0, 2) : [];
    for (const match of webMatches) {
      if (match && match.url) {
        noteLines.push('Web match: ' + (match.domain || 'online') +
          ' (' + match.url + ')');
      }
    }
  }
  if (evidence.length) {
    noteLines.push('', 'Why:', ...evidence.map((e) => '• ' + e));
  }
  if (result.recommendedNextStep) {
    noteLines.push('', 'Next: ' + String(result.recommendedNextStep).trim().slice(0, 220));
  }
  noteLines.push('', 'Decision support only, not proof.');
  const noteText = noteLines.join('\n');
  return {
    ok: true,
    checkId: check ? check.id : null,
    verdict: result.verdict,
    verdictLabel: VERDICT_LABELS[result.verdict] || 'Uncertain',
    risk,
    confidence,
    summary: result.summary || '',
    provenance: result.provenance || null,
    photoSource: result.photoSource || null,
    evidence,
    recommendedAction: result.recommendedNextStep || '',
    customerReply: result.customerReply || '',
    noteText,
    tag,
    ticketId: ticketId || null,
    source,
    usage: { used: usage.used, limit: usage.limit, remaining: usage.remaining, plan: usage.plan },
  };
}

// Tolerant field extraction: Gorgias HTTP integrations (and other tools)
// send snake_case and nested shapes. Accept them all.
function extractCheckInput(body) {
  const b = body && typeof body === 'object' ? body : {};
  const ticket = b.ticket && typeof b.ticket === 'object' ? b.ticket : {};
  const firstAttachment = (arr) => (Array.isArray(arr) && arr[0] && typeof arr[0] === 'object'
    ? (arr[0].url || arr[0].attachment_url || arr[0].href || '') : '');
  const imageUrl = b.imageUrl || b.image_url || b.attachment_url || b.attachmentUrl ||
    b.url || b.photo_url || b.photoUrl ||
    (b.image && b.image.url) || (b.attachment && b.attachment.url) ||
    firstAttachment(b.attachments) || firstAttachment(ticket.attachments) || '';
  const imageBase64 = b.imageBase64 || b.image_base64 || b.base64 || '';
  const mimeType = b.mimeType || b.mime_type || b.content_type || b.contentType || '';
  const claim = b.claim || b.claimContext || b.claim_context || b.message ||
    b.body || b.subject || ticket.subject || '';
  const ticketId = b.ticketId || b.ticket_id || ticket.id || b.id || '';
  const filename = b.fileName || b.filename || b.file_name ||
    (b.attachment && b.attachment.name) ||
    (Array.isArray(b.attachments) && b.attachments[0] &&
      b.attachments[0].name) || '';
  return {
    imageUrl: String(imageUrl || '').trim(),
    imageBase64: String(imageBase64 || ''),
    mimeType: String(mimeType || ''),
    claim: String(claim || '').slice(0, 500),
    ticketId: ticketId === '' || ticketId == null ? '' : String(ticketId).slice(0, 120),
    // Pattern-matched for screenshot tells only; never stored.
    filename: String(filename || '').slice(0, 200),
  };
}


// ---------- Gorgias connection (dashboard) ----------
// Masked view only: subdomain, email, last 4 of the key. The full key is
// encrypted at rest and never returned.
function publicGorgiasConnection(conn) {
  if (!conn) return { connected: false };
  return {
    connected: true,
    subdomain: conn.subdomain,
    email: conn.email,
    apiKeyLast4: conn.apiKeyLast4,
    updatedAt: conn.updatedAt,
  };
}

async function handleGetGorgiasConnection(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage integrations.' });
  if (!requireIntegrationAccess(res, user)) return;
  const conn = await store.getGorgiasConnection(accountOf(user).id);
  sendJson(res, 200, { ok: true, gorgias: publicGorgiasConnection(conn) });
}

async function handleSaveGorgiasConnection(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage integrations.' });
  if (!requireIntegrationAccess(res, user)) return;
  if (rateLimited('gorgias-save|' + user.id, 20, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many saves. Try again in a few minutes.' });
  }
  const body = await readBody(req);
  const subdomain = gorgias.normalizeSubdomain(body.subdomain);
  const email = normEmail(body.email);
  const apiKey = String(body.apiKey || body.api_key || '').trim();
  if (!subdomain) {
    return sendJson(res, 400, {
      error: 'Enter your Gorgias subdomain, like yourstore from yourstore.gorgias.com.',
    });
  }
  if (!EMAIL_RE.test(email)) {
    return sendJson(res, 400, { error: 'Enter the Gorgias agent email that owns the API key.' });
  }
  const existing = await store.getGorgiasConnection(accountOf(user).id);
  if (!apiKey && !existing) {
    return sendJson(res, 400, {
      error: 'Paste your Gorgias REST API key. In Gorgias it is under Settings, then REST API.',
    });
  }
  if (apiKey && (apiKey.length < 8 || apiKey.length > 300)) {
    return sendJson(res, 400, { error: 'That API key looks too short. Copy the full key from Gorgias.' });
  }
  let encrypted;
  let last4;
  if (apiKey) {
    try { encrypted = gorgias.encryptSecret(apiKey); }
    catch (err) { return sendJson(res, err.status || 500, { error: err.message }); }
    last4 = apiKey.slice(-4);
  } else {
    encrypted = existing.apiKeyEncrypted;
    last4 = existing.apiKeyLast4;
  }
  const saved = await store.saveGorgiasConnection(accountOf(user).id, {
    subdomain, email, apiKeyEncrypted: encrypted, apiKeyLast4: last4,
  });
  console.log('[nautilus] gorgias connected:', user.email, subdomain + '.gorgias.com');
  sendJson(res, 200, { ok: true, gorgias: publicGorgiasConnection(saved) });
}

async function handleDeleteGorgiasConnection(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage integrations.' });
  if (teamRoleOf(user) === 'member') {
    return sendJson(res, 403, {
      error: 'Team members cannot manage integrations. Ask an owner or admin.',
    });
  }
  await readBody(req).catch(() => ({}));
  await store.deleteGorgiasConnection(accountOf(user).id);
  console.log('[nautilus] gorgias disconnected:', user.email);
  sendJson(res, 200, { ok: true, gorgias: { connected: false } });
}

async function handleTestGorgiasConnection(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage integrations.' });
  if (!requireIntegrationAccess(res, user)) return;
  await readBody(req).catch(() => ({}));
  if (rateLimited('gorgias-test|' + user.id, 20, LOGIN_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Too many tests. Try again in a few minutes.' });
  }
  const creds = await gorgiasCredsFor(accountOf(user).id);
  if (!creds) {
    return sendJson(res, 400, { error: 'Save your Gorgias subdomain, email, and API key first.' });
  }
  try {
    await gorgias.testConnection(creds);
  } catch (err) {
    return sendJson(res, err.status || 502, { error: err.message, code: err.code });
  }
  sendJson(res, 200, { ok: true, message: 'Connected. Gorgias accepted the email and API key.' });
}

// Decrypted credentials for server-side Gorgias calls, or null.
async function gorgiasCredsFor(userId) {
  const conn = await store.getGorgiasConnection(userId);
  if (!conn) return null;
  return {
    subdomain: conn.subdomain,
    email: conn.email,
    apiKey: gorgias.decryptSecret(conn.apiKeyEncrypted),
  };
}

// ---------- Gorgias async jobs ----------
// Gorgias HTTP integrations give up after about 5 seconds, and a photo
// check takes longer than that. So /api/v1/gorgias/check validates auth
// and the saved connection, answers 202 with an empty JSON body {}
// right away, and runs the pull, check, internal note, and tag in the
// background. The empty body is deliberate: Gorgias stores HTTP
// integration responses as back-office data, and a populated response
// appears to break the Gorgias AI Agent on the same ticket (Cameron,
// Dec 30 2026: AI Agent failed only with this integration live).
// background. The direct API (/api/v1/check) stays synchronous.
//
// Dedupe: a claim map keyed by user + ticket + attachment identity stops
// retries and the verdict note's own retrigger from double-checking or
// double-counting a photo. Completed checks also dedupe through the
// store (result.gorgiasAttachmentKey), which survives restarts. A failed
// job keeps its claim for a while as a tombstone, so a failure cannot
// loop through the note retrigger; a later ticket message after the
// tombstone expires can retry it.
const GORGIAS_MAX_CONCURRENT = 2; // checker is memory-heavy on small hosts
const GORGIAS_FAILURE_TOMBSTONE_MS = 15 * 60 * 1000;
// Wait before posting the verdict note, so the Gorgias AI Agent can
// finish the customer message first; a note landing mid-processing
// may also disturb it. Override with GORGIAS_NOTE_DELAY_MS (0 = post
// immediately). Note posting is detached, so the delay does not hold
// a checker slot; a restart during the delay loses the note (the
// check itself is already recorded in Nautilus history).
const gorgiasNoteDelayMs = () => {
  const raw = Number(process.env.GORGIAS_NOTE_DELAY_MS);
  if (!Number.isFinite(raw)) return 60000;
  return Math.min(300000, Math.max(0, raw));
};
const gorgiasQueue = [];
const gorgiasPendingJobs = new Set(); // queued + running, for usage checks
const gorgiasClaims = new Map(); // claimKey -> { state, at }
let gorgiasActive = 0;

// Identity for a photo sent directly (image_url / base64) instead of
// pulled from the ticket. URL query strings are dropped because signed
// URLs change between retries; the path identifies the upload.
function directAttachmentKey(input) {
  let identity;
  if (input.imageUrl) {
    try {
      const parsed = new URL(input.imageUrl);
      identity = 'url:' + parsed.origin + parsed.pathname;
    } catch {
      identity = 'url:' + input.imageUrl;
    }
  } else {
    identity = 'b64:' + crypto.createHash('sha256')
      .update(String(input.imageBase64 || '')).digest('hex');
  }
  return 'direct:' + crypto.createHash('sha256')
    .update(String(input.ticketId || '') + '|' + identity)
    .digest('hex').slice(0, 32);
}

const gorgiasClaimKey = (userId, ticketId, attachmentKey) =>
  String(userId) + '|' + String(ticketId || '') + '|' + attachmentKey;

// Synchronous check-and-set, so two background jobs racing the same
// attachment cannot both win. Returns false when already claimed.
function claimGorgiasPhoto(claimKey) {
  const existing = gorgiasClaims.get(claimKey);
  if (existing) {
    const expired = existing.state === 'failed' &&
      Date.now() - existing.at > GORGIAS_FAILURE_TOMBSTONE_MS;
    if (!expired) return false;
    gorgiasClaims.delete(claimKey);
  }
  gorgiasClaims.set(claimKey, { state: 'running', at: Date.now() });
  return true;
}

function finishGorgiasClaim(claimKey, ok) {
  if (!claimKey) return;
  if (ok) {
    // The stored check dedupes from here, including across restarts.
    gorgiasClaims.delete(claimKey);
    return;
  }
  gorgiasClaims.set(claimKey, { state: 'failed', at: Date.now() });
  const timer = setTimeout(() => {
    const claim = gorgiasClaims.get(claimKey);
    if (claim && claim.state === 'failed') gorgiasClaims.delete(claimKey);
  }, GORGIAS_FAILURE_TOMBSTONE_MS);
  if (timer.unref) timer.unref();
}

function enqueueGorgiasJob(job) {
  gorgiasPendingJobs.add(job);
  gorgiasQueue.push(job);
  // Answer Gorgias first; start work on the next tick.
  setImmediate(pumpGorgiasQueue);
}

function pumpGorgiasQueue() {
  while (gorgiasActive < GORGIAS_MAX_CONCURRENT && gorgiasQueue.length) {
    const job = gorgiasQueue.shift();
    gorgiasActive += 1;
    runGorgiasJob(job).finally(() => {
      gorgiasActive -= 1;
      gorgiasPendingJobs.delete(job);
      pumpGorgiasQueue();
    });
  }
}

async function runGorgiasJob(job) {
  try {
    const outcome = await executeApiCheck(job);
    finishGorgiasClaim(job.claimKey, true);
    if (outcome && outcome.skipped) {
      console.log('[nautilus] gorgias check skipped:', outcome.reason,
        job.user.email, 'ticket', job.input.ticketId || '-');
    }
  } catch (err) {
    finishGorgiasClaim(job.claimKey, false);
    // No note is posted on failure: a failure note would retrigger the
    // integration and loop. The tombstone claim holds retries off.
    console.error('[nautilus] gorgias check failed:', job.user.email,
      'ticket', job.input.ticketId || '-', err.code || '', err.message);
    if (isAlertableFailure(err)) {
      queueFailureNotification({
        user: job.user, source: 'gorgias', code: err.code,
        appUrl: job.appUrl,
      });
    }
  }
}

// Run one check end to end: get the photo, dedupe, analyze, record,
// and for Gorgias post the verdict note + tag back. Used synchronously
// by /api/v1/check and in the background by /api/v1/gorgias/check.
// job.claimKey is set by the caller when the attachment identity is
// known up front (direct image), or filled in here after the pull.
async function executeApiCheck(job) {
  const { user, input, source, pullFromGorgias } = job;
  let creds = job.creds || null;
  let image;
  let attachmentKey = job.attachmentKey || '';
  let filename = input.filename || '';
  if (pullFromGorgias) {
    const located = await gorgias.locateTicketImage(creds, input.ticketId);
    if (!located) {
      // Most tickets have no photo. No usage counted, no note posted.
      return { skipped: true, reason: 'no_image_attachment' };
    }
    // Damage-only filter: pull mode fires on every ticket message, so
    // only check when the subject (input.claim, per the recommended
    // body template) or a customer message reads as a damage or
    // refund claim. Selfies, product questions, and tracking photos
    // skip with no usage and no note. No claim is taken on the photo,
    // so if the customer later adds damage words, a retrigger can
    // still check it. Direct dashboard/API checks are not filtered:
    // sending a photo there is already a deliberate check.
    if (!gorgias.damageClaimMatch(
      [input.claim, located.customerText].join('\n'))) {
      // The body template may not carry the real subject, so confirm
      // against the ticket itself before skipping.
      const ticket = await gorgias.gorgiasRequest(creds, 'GET',
        '/api/tickets/' + encodeURIComponent(input.ticketId)).catch(() => null);
      const subject = ticket && ticket.subject ? String(ticket.subject) : '';
      if (!gorgias.damageClaimMatch(subject)) {
        return { skipped: true, reason: 'not_damage_claim' };
      }
      input.claim = subject.slice(0, 500);
    }
    attachmentKey = located.attachmentKey;
    filename = located.attachmentName || filename;
    job.claimKey = gorgiasClaimKey(user.id, input.ticketId, attachmentKey);
    if (await store.hasGorgiasAttachmentCheck(user.id, input.ticketId, attachmentKey) ||
        !claimGorgiasPhoto(job.claimKey)) {
      // Already checked this exact photo, or a twin job is on it. This
      // also stops the verdict note from retriggering a second check.
      job.claimKey = ''; // not our claim to finish
      return { skipped: true, reason: 'already_checked' };
    }
    image = await gorgias.downloadTicketImage(creds, located);
    if (!input.claim) {
      // Best effort claim context from the ticket subject.
      const ticket = await gorgias.gorgiasRequest(creds, 'GET',
        '/api/tickets/' + encodeURIComponent(input.ticketId)).catch(() => null);
      if (ticket && ticket.subject) input.claim = String(ticket.subject).slice(0, 500);
    }
  } else {
    if (attachmentKey &&
        await store.hasGorgiasAttachmentCheck(user.id, input.ticketId, attachmentKey)) {
      return { skipped: true, reason: 'already_checked' };
    }
    image = input.imageBase64
      ? normalizeBase64Image(input.imageBase64, input.mimeType)
      : await fetchImageUrl(input.imageUrl);
  }
  input.imageBase64 = null; // free the duplicate multi-MB string
  const accountOwnerId = user.teamOwnerId || user.id;
  const result = await runAnalysis({
    ...image,
    claimContext: input.claim,
    photoSourceContext: {
      reuse: true,
      accountOwnerId,
      ticketId: input.ticketId,
      filename,
    },
  });
  if (attachmentKey) result.gorgiasAttachmentKey = attachmentKey;
  const check = await store.addCheck({
    userId: user.id,
    email: user.email,
    verdict: result.verdict,
    risk: Number.isFinite(result.riskScore) ? Math.round(result.riskScore) : null,
    claimContext: input.claim,
    result,
    source,
    ticketId: input.ticketId,
    photoFingerprint: result._photoFingerprint,
    accountOwnerId,
  });
  console.log('[nautilus] api check:', source, user.email, result.verdict, result.riskScore,
    input.ticketId ? 'ticket ' + input.ticketId : '');
  const payload = apiCheckResponse(result, {
    check, usage: await usageFor(user), ticketId: input.ticketId, source,
  });
  queueUsageNotification(user, payload.usage, job.appUrl);
  if (source === 'gorgias') {
    // Extra flat aliases so Gorgias response mapping can pick whichever
    // field names the rule builder expects.
    payload.internalNote = payload.noteText;
    payload.note_text = payload.noteText;
    payload.tags = [payload.tag];
    payload.verdict_label = payload.verdictLabel;
    // Post the verdict back into the ticket when Gorgias is connected.
    // Best effort: the check already counted, so a Gorgias write failure
    // is reported in the payload, not as a failed check.
    payload.gorgiasNotePosted = false;
    payload.gorgiasTagAdded = false;
    if (input.ticketId) {
      if (!creds) creds = await gorgiasCredsFor(user.id).catch(() => null);
      if (creds) {
        const delayMs = gorgiasNoteDelayMs();
        payload.gorgiasNoteDelayMs = delayMs;
        const postNote = async () => {
          try {
            await gorgias.postInternalNote(creds, input.ticketId, payload.noteText, input.claim);
            await gorgias.addTicketTag(creds, input.ticketId, payload.tag);
          } catch (err) {
            console.error('[nautilus] gorgias write-back failed:', user.email,
              'ticket', input.ticketId, err.message);
            queueFailureNotification({
              user, source: 'gorgias', code: 'gorgias_writeback_failed',
              appUrl: job.appUrl,
            });
          }
        };
        if (delayMs > 0) {
          const timer = setTimeout(postNote, delayMs);
          if (timer.unref) timer.unref();
        } else {
          await postNote();
          payload.gorgiasNotePosted = true;
          payload.gorgiasTagAdded = true;
        }
      }
    }
  }
  return payload;
}

async function handleApiCheck(req, res, source) {
  const found = await apiKeyUser(req, res);
  if (!found) return;
  const { user } = found;
  const body = await readBody(req);
  const input = extractCheckInput(body);
  // Gorgias pull mode: no image in the request, just a ticket id. Nautilus
  // fetches the photo from Gorgias itself, since Gorgias HTTP integrations
  // cannot pass an attachment URL variable.
  const pullFromGorgias = source === 'gorgias' && !input.imageUrl &&
    !input.imageBase64 && Boolean(input.ticketId);
  if (!input.imageUrl && !input.imageBase64 && !pullFromGorgias) {
    return sendJson(res, 400, {
      error: source === 'gorgias'
        ? 'Send ticket_id so Nautilus can pull the photo from Gorgias, or send image_url.'
        : 'Send imageUrl (https) or imageBase64 with the photo to check.',
      code: 'no_image',
    });
  }
  if (source !== 'gorgias') {
    // Direct API: synchronous, verdict in the response.
    const usage = await usageFor(user);
    if (usage.remaining <= 0) {
      queueUsageNotification(user, usage, accountOrigin(req));
      return sendJson(res, 429, {
        error: 'Monthly check limit reached (' + usage.used + '/' + usage.limit +
          ' on the ' + usage.plan + ' plan). Upgrade or wait for next month.',
        code: 'usage_limit_reached',
        usage: { used: usage.used, limit: usage.limit, remaining: 0, plan: usage.plan },
      });
    }
    if (!checkerConfigured()) {
      queueFailureNotification({
        user, source: 'api', code: 'checker_not_configured',
        appUrl: accountOrigin(req),
      });
      return sendJson(res, 503, {
        error: 'The checker is not configured yet (missing OPENAI_API_KEY on the server). No usage was counted.',
        code: 'checker_not_configured',
      });
    }
    body.imageBase64 = null; // input holds the only copy now
    try {
      const payload = await executeApiCheck({
        user, input, source, pullFromGorgias: false, creds: null,
        appUrl: accountOrigin(req),
      });
      return sendJson(res, 200, payload);
    } catch (err) {
      if (isAlertableFailure(err)) {
        queueFailureNotification({
          user, source: 'api', code: err.code, appUrl: accountOrigin(req),
        });
      }
      return sendJson(res, err.status || 400,
        { error: err.message, code: err.code || 'invalid_image' });
    }
  }

  // Gorgias: validate everything cheap now, answer 202, work in the
  // background. Gorgias only waits about 5 seconds for this response.
  let creds = null;
  try {
    creds = await gorgiasCredsFor(user.id);
  } catch (err) {
    if (isAlertableFailure(err)) {
      queueFailureNotification({
        user, source: 'gorgias', code: err.code, appUrl: accountOrigin(req),
      });
    }
    return sendJson(res, err.status || 500, { error: err.message, code: err.code });
  }
  if (pullFromGorgias && !creds) {
    return sendJson(res, 400, {
      error: 'Gorgias is not connected yet. In the Nautilus dashboard, open ' +
        'Integrations, then Gorgias, and save your subdomain, agent email, ' +
        'and Gorgias REST API key.',
      code: 'gorgias_not_connected',
    });
  }
  if (!checkerConfigured()) {
    queueFailureNotification({
      user, source: 'gorgias', code: 'checker_not_configured',
      appUrl: accountOrigin(req),
    });
    return sendJson(res, 503, {
      error: 'The checker is not configured yet (missing OPENAI_API_KEY on the server). No usage was counted.',
      code: 'checker_not_configured',
    });
  }
  // Direct image: the attachment identity is known now, so dedupe and
  // claim before answering. Pull mode dedupes in the background once
  // the attachment is located.
  let attachmentKey = '';
  let claimKey = '';
  if (!pullFromGorgias) {
    attachmentKey = directAttachmentKey(input);
    claimKey = gorgiasClaimKey(user.id, input.ticketId, attachmentKey);
    const existingClaim = gorgiasClaims.get(claimKey);
    if (existingClaim && existingClaim.state === 'failed' &&
        Date.now() - existingClaim.at <= GORGIAS_FAILURE_TOMBSTONE_MS) {
      return sendJson(res, 202, {}); // empty: see AI Agent note above
    }
    if (existingClaim && existingClaim.state !== 'failed') {
      return sendJson(res, 202, {});
    }
    if (await store.hasGorgiasAttachmentCheck(user.id, input.ticketId, attachmentKey)) {
      return sendJson(res, 202, {});
    }
  }
  const usage = await usageFor(user);
  // Queued and running jobs will count when they finish, so they hold
  // a slot against the monthly limit starting now.
  const pendingForUser = [...gorgiasPendingJobs]
    .filter((job) => String(job.user.id) === String(user.id)).length;
  if (usage.remaining <= pendingForUser) {
    queueUsageNotification(user, usage, accountOrigin(req));
    return sendJson(res, 429, {
      error: 'Monthly check limit reached (' + usage.used + '/' + usage.limit +
        ' on the ' + usage.plan + ' plan). Upgrade or wait for next month.',
      code: 'usage_limit_reached',
      usage: { used: usage.used, limit: usage.limit, remaining: 0, plan: usage.plan },
    });
  }
  if (claimKey && !claimGorgiasPhoto(claimKey)) {
    // Lost a race with a twin request between the checks above.
    return sendJson(res, 202, {});
  }
  enqueueGorgiasJob({
    user, input, source, pullFromGorgias, creds, attachmentKey, claimKey,
    appUrl: accountOrigin(req),
  });
  return sendJson(res, 202, {});
}

// ---------- billing (Stripe) ----------
const billingNotConfigured = (res) =>
  sendJson(res, 503, { error: 'Billing is unavailable right now. Contact support@nautiluscx.com for help.' });

async function handleBillingCheckout(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to upgrade.' });
  if (teamRoleOf(user) !== 'owner') {
    return sendJson(res, 403, {
      error: 'Only the account owner can change the plan or billing.',
    });
  }
  if (!stripe.billingConfigured()) return billingNotConfigured(res);
  const body = await readBody(req);
  const plan = String(body.plan || '').toLowerCase();
  if (plan !== 'starter' && plan !== 'growth') {
    return sendJson(res, 400, { error: 'Choose the Starter or Growth plan. Scale is custom; contact us.' });
  }
  let customerId = user.stripeCustomerId;
  if (!customerId) {
    const customer = await stripe.stripeRequest('POST', '/v1/customers', {
      email: user.email,
      name: user.name || undefined,
      metadata: { user_id: String(user.id) },
    });
    customerId = customer.id;
    await store.updateUserBilling(user.id, { stripeCustomerId: customerId });
  }
  const priceId = await stripe.ensurePriceId(store, plan);
  const origin = accountOrigin(req);
  const session = await stripe.stripeRequest('POST', '/v1/checkout/sessions', {
    mode: 'subscription',
    customer: customerId,
    client_reference_id: String(user.id),
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: origin + '/dashboard?billing=success',
    cancel_url: origin + '/dashboard?billing=cancelled',
    metadata: { user_id: String(user.id), plan },
    subscription_data: { metadata: { user_id: String(user.id), plan } },
  });
  sendJson(res, 200, { ok: true, url: session.url });
}

async function handleBillingPortal(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to manage billing.' });
  if (teamRoleOf(user) !== 'owner') {
    return sendJson(res, 403, {
      error: 'Only the account owner can change the plan or billing.',
    });
  }
  if (!stripe.billingConfigured()) return billingNotConfigured(res);
  await readBody(req).catch(() => ({})); // drain body if any
  if (!user.stripeCustomerId) {
    return sendJson(res, 400, { error: 'No billing account yet. Upgrade to a paid plan first.' });
  }
  const session = await stripe.stripeRequest('POST', '/v1/billing_portal/sessions', {
    customer: user.stripeCustomerId,
    return_url: accountOrigin(req) + '/dashboard',
  });
  sendJson(res, 200, { ok: true, url: session.url });
}

// Apply a Stripe subscription object to its user. Active/trialing (and
// past_due, while Stripe retries the card) keep the paid plan; canceled /
// unpaid / incomplete_expired drop to the free tier (20 checks/mo).
async function applySubscription(sub) {
  if (!sub) return null;
  const meta = sub.metadata || {};
  let user = null;
  if (meta.user_id) user = await store.getUserById(meta.user_id);
  if (!user) user = await store.getUserByStripeSubscriptionId(sub.id);
  if (!user && sub.customer) user = await store.getUserByStripeCustomerId(sub.customer);
  if (!user) {
    console.log('[nautilus] webhook: no user for subscription', sub.id);
    return null;
  }
  const previous = { plan: user.plan, status: user.subscriptionStatus || null };
  const itemPrice = sub.items && sub.items.data && sub.items.data[0] &&
    sub.items.data[0].price;
  let plan = meta.plan;
  if (plan !== 'starter' && plan !== 'growth' && plan !== 'scale') {
    // Scale prices are per customer, so they are not in the settings
    // history planForPriceId reads; their price metadata names the plan.
    plan = (itemPrice && itemPrice.metadata && itemPrice.metadata.plan === 'scale')
      ? 'scale'
      : await stripe.planForPriceId(store, itemPrice && itemPrice.id);
  }
  const status = sub.status || null;
  const periodEndSec = sub.current_period_end ||
    (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end);
  const fields = {
    stripeCustomerId: sub.customer || user.stripeCustomerId,
    stripeSubscriptionId: sub.id,
    subscriptionStatus: status,
    currentPeriodEnd: periodEndSec ? new Date(periodEndSec * 1000) : null,
  };
  if (['active', 'trialing', 'past_due'].includes(status) && plan && stripe.PLANS[plan]) {
    fields.plan = plan;
    // Never-worsen checks: the limit travels with the Stripe Price the
    // customer subscribed on (metadata.checks_limit, set when the price
    // was created), and an existing subscriber on the same plan keeps
    // whichever is higher, their current limit or the subscribed
    // price's limit. So moving to a cheaper price with fewer checks
    // never cuts them, and a checks rise already applied in the admin
    // save is never reverted by a renewal webhook. Only a genuinely
    // new plan assignment takes the subscribed/live limit as is.
    const priceMeta = itemPrice && itemPrice.metadata;
    const metaLimit = priceMeta ? Number(priceMeta.checks_limit) : NaN;
    if (plan === 'scale') {
      // Scale terms are negotiated per customer, so the subscribed price
      // is the deal, exactly: no never-worsen max, or an agreed checks
      // cut could never take effect. Sync the stored terms from the
      // price actually subscribed, so whichever Scale payment link the
      // customer paid is the deal on record.
      const scaleLimit = (Number.isInteger(metaLimit) && metaLimit > 0)
        ? metaLimit
        : (user.scaleChecksLimit || user.checksLimit);
      fields.checksLimit = scaleLimit;
      fields.scaleChecksLimit = scaleLimit;
      if (itemPrice && Number.isInteger(itemPrice.unit_amount)) {
        fields.scaleAmountCents = itemPrice.unit_amount;
      }
      if (itemPrice && itemPrice.id) fields.scaleStripePriceId = itemPrice.id;
      fields.scaleStatus = 'active';
      fields.scaleCheckoutUrl = null;
      fields.scaleCheckoutExpiresAt = null;
    } else {
      const subscribedLimit = (Number.isInteger(metaLimit) && metaLimit > 0)
        ? metaLimit
        : (user.plan === plan && user.checksLimit
          ? user.checksLimit
          : (await stripe.getPricing(store))[plan].checksLimit);
      fields.checksLimit = (user.plan === plan && user.checksLimit)
        ? Math.max(user.checksLimit, subscribedLimit)
        : subscribedLimit;
      if (user.plan === 'scale' || user.scaleAmountCents != null) {
        // They moved onto a standard plan; stale Scale terms must not
        // resurface in the admin or in estimated MRR.
        fields.scaleAmountCents = null;
        fields.scaleChecksLimit = null;
        fields.scaleStatus = null;
        fields.scaleStripePriceId = null;
        fields.scaleCheckoutUrl = null;
        fields.scaleCheckoutExpiresAt = null;
      }
    }
  } else if (['canceled', 'unpaid', 'incomplete_expired'].includes(status)) {
    fields.plan = 'free';
    fields.checksLimit = stripe.PLANS.free.checksLimit;
    if (status === 'canceled') fields.stripeSubscriptionId = null;
    if (plan === 'scale' || user.plan === 'scale') {
      fields.scaleAmountCents = null;
      fields.scaleChecksLimit = null;
      fields.scaleStatus = null;
      fields.scaleStripePriceId = null;
      fields.scaleCheckoutUrl = null;
      fields.scaleCheckoutExpiresAt = null;
    }
  }
  const updated = await store.updateUserBilling(user.id, fields);
  console.log('[nautilus] billing:', user.email, 'plan', fields.plan || user.plan, 'status', status);
  return {
    user: updated || user,
    previous,
    plan: fields.plan || user.plan,
    status,
    subscriptionId: sub.id,
  };
}

// Billing emails are deduped in memory by subscription/invoice + kind,
// because checkout.session.completed and customer.subscription.created
// describe the same purchase, and Stripe retries webhooks. A restart
// can allow one duplicate; that is safer than dropping the email.
const billingEmailKeys = new Set();
async function sendBillingEmail(req, user, kind, extra = {}, dedupeKey) {
  if (!user || !user.email) return { ok: false, skipped: true };
  if (dedupeKey) {
    if (billingEmailKeys.has(dedupeKey)) return { ok: false, skipped: true, duplicate: true };
    billingEmailKeys.add(dedupeKey);
    if (billingEmailKeys.size > 500) {
      billingEmailKeys.delete(billingEmailKeys.values().next().value);
    }
  }
  const plan = extra.plan || user.plan;
  return sendTemplateEmail('billing', user.email, {
    name: user.name,
    kind,
    planName: stripe.PLANS[plan] ? stripe.PLANS[plan].name : plan,
    amountCents: extra.amountCents,
    currency: extra.currency,
    currentPeriodEnd: extra.currentPeriodEnd || user.currentPeriodEnd,
    appUrl: accountOrigin(req),
    invoiceUrl: extra.invoiceUrl,
  });
}

async function handleStripeWebhook(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const raw = await readRawBody(req);
  if (!secret) return billingNotConfigured(res);
  if (!stripe.verifyWebhookSignature(raw, req.headers['stripe-signature'], secret)) {
    return sendJson(res, 400, { error: 'Invalid webhook signature.' });
  }
  let event;
  try { event = JSON.parse(raw); } catch { return sendJson(res, 400, { error: 'Invalid JSON.' }); }
  const obj = event.data && event.data.object;
  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const userId = obj.client_reference_id || (obj.metadata && obj.metadata.user_id);
        if (userId) {
          await store.updateUserBilling(userId, {
            stripeCustomerId: obj.customer || undefined,
            stripeSubscriptionId: obj.subscription || undefined,
          });
        }
        // Pull the subscription for authoritative status/plan/period.
        let applied = null;
        if (obj.subscription && stripe.billingConfigured()) {
          const sub = await stripe.stripeRequest('GET', '/v1/subscriptions/' + obj.subscription);
          if (!sub.metadata || !sub.metadata.user_id) {
            sub.metadata = { ...(sub.metadata || {}), user_id: userId, plan: obj.metadata && obj.metadata.plan };
          }
          applied = await applySubscription(sub);
        } else if (userId && obj.metadata && stripe.PLANS[obj.metadata.plan]) {
          const plan = obj.metadata.plan;
          const existing = await store.getUserById(userId);
          // Scale has no live global limit; its terms ride in the
          // checkout metadata and apply exactly. Standard plans keep
          // the never-worsen max against the live limit.
          const metaLimit = Number(obj.metadata.checks_limit);
          const liveLimit = plan === 'scale'
            ? (Number.isInteger(metaLimit) && metaLimit > 0
              ? metaLimit
              : (existing && (existing.scaleChecksLimit || existing.checksLimit)))
            : (await stripe.getPricing(store))[plan].checksLimit;
          const fields = {
            plan,
            checksLimit: plan === 'scale'
              ? liveLimit
              : ((existing && existing.plan === plan && existing.checksLimit)
                ? Math.max(existing.checksLimit, liveLimit)
                : liveLimit),
            subscriptionStatus: 'active',
          };
          if (plan === 'scale') {
            fields.scaleChecksLimit = liveLimit;
            const metaAmount = Number(obj.metadata.amount_cents);
            if (Number.isInteger(metaAmount) && metaAmount > 0) {
              fields.scaleAmountCents = metaAmount;
            }
            fields.scaleStatus = 'active';
            fields.scaleCheckoutUrl = null;
            fields.scaleCheckoutExpiresAt = null;
          }
          const updated = await store.updateUserBilling(userId, fields);
          if (updated) applied = { user: updated, plan, status: 'active' };
        }
        if (applied && ['active', 'trialing'].includes(applied.status || 'active')) {
          await sendBillingEmail(req, applied.user, 'subscription_active', {
            plan: applied.plan,
            amountCents: obj.amount_total,
            currency: obj.currency,
          }, 'billing:' + (obj.subscription || obj.id) + ':active');
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const applied = await applySubscription(obj);
        if (applied) {
          const periodKey = applied.user.currentPeriodEnd || '';
          if (event.type === 'customer.subscription.deleted' ||
              applied.status === 'canceled') {
            await sendBillingEmail(req, applied.user, 'subscription_canceled', {
              plan: applied.previous.plan,
            }, 'billing:' + obj.id + ':canceled');
          } else if (['active', 'trialing'].includes(applied.status) &&
              (event.type === 'customer.subscription.created' ||
               applied.previous.plan !== applied.plan)) {
            await sendBillingEmail(req, applied.user,
              applied.previous.plan && applied.previous.plan !== 'free' &&
                applied.previous.plan !== applied.plan
                ? 'subscription_updated' : 'subscription_active',
              { plan: applied.plan },
              'billing:' + obj.id + ':' +
                (applied.previous.plan !== applied.plan
                  ? 'updated:' + applied.plan + ':' + periodKey : 'active'));
          }
        }
        break;
      }
      case 'invoice.payment_failed':
      case 'invoice.payment_action_required': {
        const user = await store.getUserByStripeCustomerId(obj.customer);
        if (user) {
          const updated = await store.updateUserBilling(
            user.id, { subscriptionStatus: 'past_due' });
          console.log('[nautilus] billing: payment failed for', user.email);
          await sendBillingEmail(req, updated || user, 'payment_failed', {
            amountCents: obj.amount_due,
            currency: obj.currency,
            invoiceUrl: obj.hosted_invoice_url,
          }, 'billing:' + obj.id + ':payment_failed');
        }
        break;
      }
      case 'invoice.payment_succeeded':
      case 'invoice.paid': {
        const user = await store.getUserByStripeCustomerId(obj.customer);
        if (user && obj.amount_paid > 0) {
          await sendBillingEmail(req, user, 'payment_succeeded', {
            amountCents: obj.amount_paid,
            currency: obj.currency,
            invoiceUrl: obj.hosted_invoice_url,
          }, 'billing:' + obj.id + ':payment_succeeded');
        }
        break;
      }
      default:
        break; // ignore everything else
    }
  } catch (err) {
    console.error('[nautilus] webhook handling failed:', event.type, err.message);
    return sendJson(res, 500, { error: 'Webhook handling failed.' });
  }
  sendJson(res, 200, { received: true });
}


// ---------- admin ----------
async function requireAdmin(req, res) {
  const user = await currentUser(req);
  if (!user) { sendJson(res, 401, { error: 'Log in first.' }); return null; }
  if (!isAdmin(user)) { sendJson(res, 403, { error: 'Admin access only.' }); return null; }
  return user;
}

async function handleAdminOverview(req, res, url) {
  if (!(await requireAdmin(req, res))) return;
  const overview = await store.adminOverview(50, url.searchParams.get('q') || '');
  // DB expiry is operator-supplied (free-tier databases expire); never
  // hardcode a date here, set DB_EXPIRES_AT in the environment instead.
  const dbExpiry = process.env.DB_EXPIRES_AT
    ? new Date(process.env.DB_EXPIRES_AT) : null;
  sendJson(res, 200, {
    ok: true,
    ...overview,
    totals: {
      ...overview.totals,
      checkerConfigured: checkerConfigured(),
      billingConfigured: stripe.billingConfigured(),
      webMatchConfigured: googleVision.googleVisionConfigured(),
      ...emailLib.publicEmailConfig(),
    },
    analytics: {
      ...(overview.analytics || {}),
      health: {
        checkerConfigured: checkerConfigured(),
        billingConfigured: stripe.billingConfigured(),
        webMatchConfigured: googleVision.googleVisionConfigured(),
        ...emailLib.publicEmailConfig(),
        storage: process.env.DATABASE_URL ? 'postgres' : 'file',
        dbExpiresAt: dbExpiry && !Number.isNaN(dbExpiry.getTime())
          ? dbExpiry.toISOString() : null,
        serverTime: new Date().toISOString(),
        lastWebhookAt: null, // no webhook tracking yet
      },
    },
  });
}

// Admin Email section: secret-free config status, template catalog
// and previews, recent delivery logs, and a rate-limited test send.
// Logs hold metadata only, never an email body or secret link.
async function handleAdminEmail(req, res, url) {
  if (!(await requireAdmin(req, res))) return;
  const limit = Number(url.searchParams.get('limit')) || 100;
  const [logs, stats] = await Promise.all([
    store.listEmailLogs(limit),
    store.emailLogStats(),
  ]);
  sendJson(res, 200, {
    ok: true,
    config: emailLib.adminEmailConfig(),
    templates: emailLib.listEmailTemplates(),
    logs,
    stats,
  });
}

async function handleAdminEmailPreview(req, res, templateId) {
  if (!(await requireAdmin(req, res))) return;
  const preview = emailLib.previewEmailTemplate(templateId, accountOrigin(req));
  if (!preview) return sendJson(res, 404, { error: 'Email template not found.' });
  sendJson(res, 200, { ok: true, preview });
}

async function handleAdminEmailTest(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const templateId = String(body.template || '').trim();
  const to = normEmail(body.to || admin.email);
  const preview = emailLib.previewEmailTemplate(templateId, accountOrigin(req));
  if (!preview) return sendJson(res, 400, { error: 'Choose an email template to test.' });
  if (!EMAIL_RE.test(to)) return sendJson(res, 400, { error: 'Enter a valid test recipient email.' });
  if (rateLimited('admin-email-test|' + admin.id + '|' + clientIp(req), 10, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, {
      error: 'Test email limit reached for this hour. Try again later.',
    });
  }
  const result = await sendEmailContent({
    template: preview.id,
    to,
    content: preview,
    subjectPrefix: '[Test] ',
  });
  console.log('[nautilus] admin email test:', admin.email, '->', to,
    preview.id, result.ok ? '(sent)' : '(not sent)');
  const payload = {
    ok: result.ok || result.skipped,
    sent: result.ok,
    skipped: result.skipped,
    configured: emailService.configured,
    provider: result.provider,
    template: preview.id,
    to,
    error: result.error || null,
    log: result.log || null,
  };
  return sendJson(res, result.ok || result.skipped ? 200 : 502, payload);
}


// Admin Pricing section: live Starter/Growth price and checks. Saving
// creates a new Stripe monthly Price per changed plan, and for any
// unchanged plan missing a usable price (see stripe.updatePricing);
// existing subscribers only ever move to a cheaper price and a higher
// checks limit, never a worse deal.
async function pricingPayload() {
  const pricing = await stripe.getPricing(store);
  const stripePriceIds = {};
  const envOverrides = {};
  for (const plan of stripe.PAID_PLANS) {
    stripePriceIds[plan] = await store.getSetting('stripe_price_' + plan) || null;
    envOverrides[plan] = Boolean(process.env['STRIPE_PRICE_' + plan.toUpperCase()]);
  }
  // Scale has no global price; the Pricing section lists each Scale
  // customer's own terms instead. Admin only, like the rest of this.
  const scaleCustomers = typeof store.listScaleCustomers === 'function'
    ? (await store.listScaleCustomers()).map((u) => ({
      id: u.id, name: u.name, company: u.company, email: u.email,
      plan: u.plan, subscriptionStatus: u.subscriptionStatus,
      checksLimit: u.checksLimit,
      scaleAmountCents: u.scaleAmountCents,
      scaleChecksLimit: u.scaleChecksLimit,
      scaleStatus: u.scaleStatus,
      scaleStripePriceId: u.scaleStripePriceId,
      scaleCheckoutUrl: u.scaleCheckoutUrl,
      scaleCheckoutExpiresAt: u.scaleCheckoutExpiresAt,
    }))
    : [];
  return {
    pricing,
    billingConfigured: stripe.billingConfigured(),
    stripePriceIds,
    envOverrides,
    scaleCustomers,
  };
}

async function handleAdminPricing(req, res) {
  if (!(await requireAdmin(req, res))) return;
  sendJson(res, 200, { ok: true, ...(await pricingPayload()) });
}

async function handleAdminPricingSave(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  if (rateLimited('admin-pricing|' + admin.id + '|' + clientIp(req), 20, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Pricing save limit reached for this hour. Try again later.' });
  }
  const body = await readBody(req);
  let result;
  try {
    result = await stripe.updatePricing(store, body);
  } catch (err) {
    if (err.status) return sendJson(res, err.status, { error: err.message });
    throw err;
  }
  for (const plan of result.changed) {
    console.log('[nautilus] admin pricing:', admin.email, 'set', plan,
      'to $' + (result.pricing[plan].amountCents / 100) + '/mo,',
      result.pricing[plan].checksLimit, 'checks/mo',
      result.stripePriceIds[plan] ? '(new Stripe price ' + result.stripePriceIds[plan] + ')' : '(no Stripe price created)',
      'existing subscribers moved only to a cheaper price / higher checks');
  }
  for (const plan of result.createdMissingStripePrices) {
    console.log('[nautilus] admin pricing:', admin.email,
      'created missing Stripe price for unchanged', plan,
      '(new Stripe price ' + result.stripePriceIds[plan] + ')');
  }
  sendJson(res, 200, {
    ok: true,
    ...(await pricingPayload()),
    changed: result.changed,
    createdMissingStripePrices: result.createdMissingStripePrices,
    newStripePriceIds: result.stripePriceIds,
    updatedUsers: result.updatedUsers,
    migratedSubscriptions: result.migratedSubscriptions,
  });
}

// Strong, copy-friendly temporary password: 4 groups of 4 from an
// unambiguous alphabet (~93 bits). Returned to the admin exactly once.
function generateTempPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const groups = [];
  for (let g = 0; g < 4; g++) {
    let group = '';
    for (let i = 0; i < 4; i++) group += alphabet[crypto.randomInt(alphabet.length)];
    groups.push(group);
  }
  return groups.join('-');
}

// Admin creates a customer account manually (e.g. onboarding a team by
// hand). A welcome email with a verification link is sent when email
// is configured. A generated temporary password is still returned once
// for the admin to share; it is never emailed.
async function handleAdminCreateUser(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const email = normEmail(body.email);
  const name = String(body.name || '').trim().slice(0, 120);
  const company = String(body.company || '').trim().slice(0, 120);
  const plan = String(body.plan || 'free').toLowerCase();
  const providedPassword = body.password == null ? '' : String(body.password);
  if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'Enter a valid email for the customer.' });
  if (!stripe.PLANS[plan] || plan === 'scale') {
    return sendJson(res, 400, { error: 'Plan must be free, starter, or growth. Create the customer first, then assign Scale with its price and checks from their customer page.' });
  }
  if (providedPassword && providedPassword.length < 8) {
    return sendJson(res, 400, { error: 'Use a password of at least 8 characters, or leave it blank to generate one.' });
  }
  if (providedPassword.length > 128) return sendJson(res, 400, { error: 'That password is too long.' });
  const tempPassword = providedPassword ? null : generateTempPassword();
  const passwordHash = await auth.hashPassword(providedPassword || tempPassword);
  const checksLimit = (await stripe.getPricing(store))[plan].checksLimit;
  const user = await store.createUser({
    email, passwordHash, name, company, plan, checksLimit,
  });
  if (!user) {
    return sendJson(res, 409, { error: 'An account with that email already exists.' });
  }
  console.log('[nautilus] admin create customer:', admin.email, '->', user.email,
    '(' + plan + ', ' + checksLimit + ' checks/mo' +
    (tempPassword ? ', temporary password generated' : '') + ')');
  const welcome = await sendWelcomeEmail(req, user, {
    adminCreated: true,
    planName: stripe.PLANS[plan].name,
  });
  sendJson(res, 201, {
    ok: true,
    user: publicUser(welcome.user),
    emailVerification: {
      required: true,
      sent: welcome.result.ok,
      configured: emailService.configured,
    },
    // Present only when generated; shown to the admin once, never stored raw.
    ...(tempPassword ? { tempPassword } : {}),
  });
}

async function handleAdminSetPlan(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const plan = String(body.plan || '').toLowerCase();
  if (!stripe.PLANS[plan] || plan === 'scale') {
    return sendJson(res, 400, { error: 'Plan must be free, starter, or growth. Assign Scale with its price and checks in the Scale section below.' });
  }
  const checksLimit = (await stripe.getPricing(store))[plan].checksLimit;
  const before = await store.getUserById(userId);
  if (before && before.teamOwnerId) {
    return sendJson(res, 400, {
      error: 'That login is a team seat. Change the plan on the account owner.',
    });
  }
  const user = await store.setUserPlan(userId, plan, checksLimit);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  if (before && before.scaleStatus === 'pending' &&
      before.scaleStripePriceId && stripe.billingConfigured()) {
    // Their unpaid Scale payment link should not start a deal the admin
    // just replaced. Best effort; the plan change already saved.
    await stripe.stripeRequest(
      'POST', '/v1/prices/' + before.scaleStripePriceId, { active: false })
      .catch(() => {});
  }
  console.log('[nautilus] admin plan override:', admin.email, 'set', user.email,
    'to', plan, '(' + checksLimit + ' checks/mo)');
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

// Assign Scale (highest tier, custom price and checks) to one customer.
// Stripe only: if they already have a live Stripe subscription, it moves
// to a new Scale price (new price from the next renewal, no proration,
// new checks right away). If they do not, a Stripe Checkout payment
// link is created for the admin to send; Scale starts when they pay
// and the webhook lands. Their current plan is untouched until then.
// A failed Stripe step archives any price just created and saves
// nothing, so the admin can simply retry.
async function handleAdminScale(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  if (rateLimited('admin-scale|' + admin.id + '|' + clientIp(req), 20, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, { error: 'Scale assignment limit reached for this hour. Try again later.' });
  }
  const body = await readBody(req);
  let terms;
  try {
    terms = stripe.validateScaleInput(body);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
  const mode = String(body.mode || 'stripe').toLowerCase();
  if (mode !== 'stripe') {
    return sendJson(res, 400, { error: 'Scale is Stripe only. They pay by Stripe subscription or payment link.' });
  }
  const user = await store.getUserById(userId);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  if (user.teamOwnerId) {
    return sendJson(res, 400, {
      error: 'That login is a team seat. Assign Scale to the account owner.',
    });
  }
  if (user.isSuspended) {
    return sendJson(res, 400, { error: 'That account is suspended. Reactivate it before assigning Scale.' });
  }
  const sameTerms = user.scaleAmountCents === terms.amountCents &&
    user.scaleChecksLimit === terms.checksLimit;
  const archivePrice = async (priceId) => {
    if (priceId && stripe.billingConfigured()) {
      await stripe.stripeRequest('POST', '/v1/prices/' + priceId, { active: false })
        .catch(() => {});
    }
  };
  // Their live Stripe subscription, verified with Stripe, never trusted
  // from the database alone. Null when there is none.
  let liveSub = null;
  if (user.stripeSubscriptionId) {
    if (!stripe.billingConfigured()) {
      return sendJson(res, 409, { error: 'This customer has a Stripe subscription on record, but Stripe is not configured here, so it cannot be checked. Configure Stripe first.' });
    }
    try {
      const sub = await stripe.stripeRequest(
        'GET', '/v1/subscriptions/' + user.stripeSubscriptionId);
      if (['active', 'trialing', 'past_due'].includes(sub.status)) liveSub = sub;
    } catch (err) {
      if (!/No such subscription/.test(err.message)) {
        return sendJson(res, err.status || 502, { error: err.message });
      }
    }
  }

  if (!stripe.billingConfigured()) {
    return sendJson(res, 503, { error: 'Stripe is not configured yet. Configure Stripe first. Scale is Stripe only.' });
  }
  if (sameTerms && user.plan === 'scale' && user.scaleStatus === 'active' && liveSub) {
    return sendJson(res, 200, {
      ok: true, noChange: true, user: publicUser(user),
      scale: { status: 'active', mode, stripePriceId: user.scaleStripePriceId },
    });
  }
  const checkoutStillValid = user.scaleCheckoutUrl &&
    user.scaleCheckoutExpiresAt &&
    new Date(user.scaleCheckoutExpiresAt).getTime() > Date.now();
  if (sameTerms && user.scaleStatus === 'pending' && checkoutStillValid && !liveSub) {
    return sendJson(res, 200, {
      ok: true, noChange: true, user: publicUser(user),
      scale: {
        status: 'pending', mode,
        checkoutUrl: user.scaleCheckoutUrl,
        checkoutExpiresAt: user.scaleCheckoutExpiresAt,
        stripePriceId: user.scaleStripePriceId,
      },
    });
  }

  // Reuse the pending price when only the payment link expired; any
  // other save mints a fresh price for the agreed terms.
  let made = null;
  let priceId = null;
  let productId = user.scaleStripeProductId || null;
  if (sameTerms && user.scaleStatus === 'pending' && user.scaleStripePriceId && !liveSub) {
    priceId = user.scaleStripePriceId;
  } else {
    try {
      made = await stripe.createScalePrice(user, terms);
    } catch (err) {
      return sendJson(res, err.status || 502, { error: err.message });
    }
    priceId = made.priceId;
    productId = made.productId;
  }
  const rollback = async () => { if (made) await archivePrice(made.priceId); };

  if (liveSub) {
    const items = (liveSub.items && Array.isArray(liveSub.items.data))
      ? liveSub.items.data : [];
    if (items.length !== 1) {
      await rollback();
      return sendJson(res, 409, { error: 'That Stripe subscription has ' + items.length + ' items, so it cannot be moved to Scale safely here. Sort it out in Stripe first.' });
    }
    let updatedSub;
    try {
      updatedSub = await stripe.stripeRequest(
        'POST', '/v1/subscriptions/' + liveSub.id, {
          items: [{ id: items[0].id, price: priceId }],
          proration_behavior: 'none',
          metadata: { user_id: String(user.id), plan: 'scale' },
        });
    } catch (err) {
      await rollback();
      return sendJson(res, err.status || 502, { error: err.message });
    }
    const periodEndSec = updatedSub.current_period_end ||
      (updatedSub.items && updatedSub.items.data && updatedSub.items.data[0] &&
        updatedSub.items.data[0].current_period_end);
    const updated = await store.updateUserBilling(user.id, {
      plan: 'scale',
      checksLimit: terms.checksLimit,
      stripeSubscriptionId: liveSub.id,
      subscriptionStatus: updatedSub.status || liveSub.status,
      currentPeriodEnd: periodEndSec ? new Date(periodEndSec * 1000) : user.currentPeriodEnd,
      scaleAmountCents: terms.amountCents,
      scaleChecksLimit: terms.checksLimit,
      scaleStatus: 'active',
      scaleStripePriceId: priceId,
      scaleStripeProductId: productId,
      scaleCheckoutUrl: null,
      scaleCheckoutExpiresAt: null,
    });
    if (user.scaleStripePriceId && user.scaleStripePriceId !== priceId) {
      await archivePrice(user.scaleStripePriceId);
    }
    console.log('[nautilus] admin scale:', admin.email, 'moved', user.email,
      'to Scale $' + (terms.amountCents / 100) + '/mo,', terms.checksLimit,
      'checks/mo (existing Stripe subscription, new price from next renewal)');
    return sendJson(res, 200, {
      ok: true, user: publicUser(updated),
      scale: { status: 'active', mode, stripePriceId: priceId },
    });
  }

  // No live subscription: payment link. Scale starts on payment.
  let customerId = user.stripeCustomerId;
  if (!customerId) {
    try {
      const customer = await stripe.stripeRequest('POST', '/v1/customers', {
        email: user.email,
        name: user.name || undefined,
        metadata: { user_id: String(user.id) },
      });
      customerId = customer.id;
      await store.updateUserBilling(user.id, { stripeCustomerId: customerId });
    } catch (err) {
      await rollback();
      return sendJson(res, err.status || 502, { error: err.message });
    }
  }
  const origin = accountOrigin(req);
  const expiresAtSec = Math.floor(Date.now() / 1000) + 23 * 60 * 60;
  const scaleMeta = {
    user_id: String(user.id), plan: 'scale',
    checks_limit: String(terms.checksLimit),
    amount_cents: String(terms.amountCents),
  };
  let session;
  try {
    session = await stripe.stripeRequest('POST', '/v1/checkout/sessions', {
      mode: 'subscription',
      customer: customerId,
      client_reference_id: String(user.id),
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: origin + '/dashboard?billing=success',
      cancel_url: origin + '/dashboard?billing=cancelled',
      expires_at: expiresAtSec,
      metadata: scaleMeta,
      subscription_data: { metadata: scaleMeta },
    });
  } catch (err) {
    await rollback();
    return sendJson(res, err.status || 502, { error: err.message });
  }
  const checkoutExpiresAt = session.expires_at
    ? new Date(session.expires_at * 1000)
    : new Date(expiresAtSec * 1000);
  const updated = await store.updateUserBilling(user.id, {
    scaleAmountCents: terms.amountCents,
    scaleChecksLimit: terms.checksLimit,
    scaleStatus: 'pending',
    scaleStripePriceId: priceId,
    scaleStripeProductId: productId,
    scaleCheckoutUrl: session.url,
    scaleCheckoutExpiresAt: checkoutExpiresAt,
  });
  if (user.scaleStripePriceId && user.scaleStripePriceId !== priceId) {
    await archivePrice(user.scaleStripePriceId);
  }
  console.log('[nautilus] admin scale:', admin.email, 'sent', user.email,
    'a Scale payment link $' + (terms.amountCents / 100) + '/mo,',
    terms.checksLimit, 'checks/mo (starts when they pay)');
  return sendJson(res, 200, {
    ok: true, user: publicUser(updated),
    scale: {
      status: 'pending', mode,
      checkoutUrl: session.url,
      checkoutExpiresAt: checkoutExpiresAt.toISOString(),
      stripePriceId: priceId,
    },
  });
}

// Full customer record for the admin detail panel. Admin notes and Stripe
// IDs are included here only, never in publicUser.
function adminUserDetail(detail) {
  const u = detail.user;
  return {
    id: u.id, name: u.name, company: u.company, email: u.email,
    plan: u.plan, checksLimit: u.checksLimit,
    subscriptionStatus: u.subscriptionStatus,
    currentPeriodEnd: u.currentPeriodEnd,
    stripeCustomerId: u.stripeCustomerId,
    stripeSubscriptionId: u.stripeSubscriptionId,
    scaleAmountCents: u.scaleAmountCents == null ? null : u.scaleAmountCents,
    scaleChecksLimit: u.scaleChecksLimit == null ? null : u.scaleChecksLimit,
    scaleStatus: u.scaleStatus || null,
    scaleStripePriceId: u.scaleStripePriceId || null,
    scaleCheckoutUrl: u.scaleCheckoutUrl || null,
    scaleCheckoutExpiresAt: u.scaleCheckoutExpiresAt || null,
    billingConfigured: stripe.billingConfigured(),
    isSuspended: u.isSuspended,
    emailVerified: Boolean(u.emailVerified),
    twoFactorEnabled: Boolean(u.twoFactorEnabled),
    recoveryCodesRemaining: u.recoveryCodesRemaining || 0,
    emailVerifiedAt: u.emailVerifiedAt || null,
    isAdmin: isAdmin(u),
    adminNotes: u.adminNotes || '',
    usageResetAt: u.usageResetAt || null,
    usageThisMonth: detail.usageThisMonth,
    checksAllTime: detail.checksAllTime,
    teamRole: teamRoleOf(u),
    team: detail.team ? {
      members: detail.team.members.map(publicTeamMember),
      invites: detail.team.invites.map(publicTeamInvite),
      seatLimit: seatLimitFor(u.plan),
    } : null,
    recentChecks: detail.recentChecks,
    createdAt: u.createdAt,
  };
}

async function handleAdminUserDetail(req, res, userId) {
  if (!(await requireAdmin(req, res))) return;
  const detail = await store.getAdminUserDetail(userId);
  if (!detail) return sendJson(res, 404, { error: 'User not found.' });
  sendJson(res, 200, { ok: true, customer: adminUserDetail(detail) });
}

async function handleAdminSuspend(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const suspended = Boolean(body.suspended);
  if (String(admin.id) === String(userId)) {
    return sendJson(res, 400, { error: 'You cannot suspend your own account.' });
  }
  const user = await store.setUserSuspended(userId, suspended);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin', suspended ? 'suspend:' : 'reactivate:',
    admin.email, '->', user.email);
  sendJson(res, 200, { ok: true, user: publicUser(user), isSuspended: user.isSuspended });
}

async function handleAdminResetUsage(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  await readBody(req).catch(() => ({}));
  const target = await store.getUserById(userId).catch(() => null);
  const user = await store.resetUserUsage(
    target && target.teamOwnerId ? target.teamOwnerId : userId);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin usage reset:', admin.email, '->', user.email);
  sendJson(res, 200, { ok: true, user: publicUser(user), usageResetAt: user.usageResetAt });
}

async function handleAdminNotes(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const notes = String(body.notes || '').slice(0, 4000);
  const user = await store.setAdminNotes(userId, notes);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin notes updated:', admin.email, '->', user.email);
  sendJson(res, 200, { ok: true, adminNotes: user.adminNotes });
}

// Admin edits a customer's name, company, and login email from the
// drawer. Sessions point at the user id, not the email, so changing
// the email preserves existing sessions. The customer uses the new
// email with the same password for future logins.
async function handleAdminUpdateProfile(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const { profile, error } = parseProfile(await readBody(req), { allowEmail: true });
  if (error) return sendJson(res, 400, { error });
  let target = null;
  try { target = await store.getUserById(userId); } catch (err) {
    if (err.code !== '22P02') throw err;
  }
  if (!target) return sendJson(res, 404, { error: 'User not found.' });
  if (profile.email) {
    if (isAdmin(target) && !adminEmails().includes(profile.email)) {
      return sendJson(res, 400, {
        error: 'That email would remove admin access. Update ADMIN_EMAILS first.',
      });
    }
  }
  const user = await store.updateUserProfile(userId, profile);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  if (user.duplicateEmail) {
    return sendJson(res, 409, { error: 'Another account already uses that email.' });
  }
  console.log('[nautilus] admin profile updated:', admin.email, '->', user.email);
  let emailChange = null;
  if (profile.email && normEmail(target.email) !== profile.email) {
    // Store already cleared verification + old reset tokens. Issue a
    // fresh verification link for the new address and notify both
    // inboxes, so a mistaken or hostile change is visible at once.
    const verification = await issueEmailVerification(req, user);
    const [oldResult, newResult] = await Promise.all([
      sendTemplateEmail('emailChanged', target.email, {
        name: user.name,
        oldEmail: target.email,
        newEmail: user.email,
        appUrl: accountOrigin(req),
        recipient: 'old',
      }),
      sendTemplateEmail('emailChanged', user.email, {
        name: user.name,
        oldEmail: target.email,
        newEmail: user.email,
        appUrl: accountOrigin(req),
        verifyUrl: verification.url,
        recipient: 'new',
      }),
    ]);
    emailChange = {
      sentToOldEmail: oldResult.ok,
      sentToNewEmail: newResult.ok,
      configured: emailService.configured,
      verificationRequired: true,
    };
    return sendJson(res, 200, {
      ok: true, user: publicUser(verification.user), emailChange,
    });
  }
  sendJson(res, 200, { ok: true, user: publicUser(user), emailChange });
}

async function handleAdminPasswordReset(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  await readBody(req).catch(() => ({}));
  let target = null;
  try { target = await store.getUserById(userId); } catch (err) {
    if (err.code !== '22P02') throw err;
  }
  if (!target) return sendJson(res, 404, { error: 'User not found.' });
  const reset = await issuePasswordReset(req, target);
  if (!reset) return sendJson(res, 404, { error: 'User not found.' });
  const emailResult = await sendTemplateEmail('passwordReset', target.email, {
    name: target.name,
    resetUrl: reset.url,
  });
  console.log('[nautilus] admin password-reset link generated:', admin.email,
    '->', target.email, emailResult.ok ? '(email sent)' : '(email not sent)');
  // The raw token is still returned to the admin exactly once as a
  // fallback for when email is unconfigured or delivery fails.
  sendJson(res, 200, {
    ok: true,
    emailSent: emailResult.ok,
    emailConfigured: emailService.configured,
    resetUrl: reset.url,
    expiresAt: reset.expiresAt.toISOString(),
  });
}

// Locked-out customer rescue: clears their authenticator secret,
// recovery codes, and open login challenges so password alone works
// again. They can set 2FA up fresh from their dashboard.
async function handleAdminResetTwoFactor(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  await readBody(req).catch(() => ({}));
  const target = await store.getUserById(userId).catch(() => null);
  if (!target) return sendJson(res, 404, { error: 'User not found.' });
  const updated = await store.clearTotp(userId);
  if (!updated) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin 2fa reset:', admin.email, '->', target.email);
  sendJson(res, 200, {
    ok: true, user: publicUser(updated), twoFactorEnabled: false,
  });
}

async function handleAdminDeleteUser(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  await readBody(req).catch(() => ({}));
  if (String(admin.id) === String(userId)) {
    return sendJson(res, 400, { error: 'You cannot delete your own account.' });
  }
  const target = await store.getUserById(userId).catch(() => null);
  if (!target) return sendJson(res, 404, { error: 'User not found.' });
  if (isAdmin(target)) {
    return sendJson(res, 400, { error: 'Admin accounts cannot be deleted here.' });
  }
  const deleted = await store.deleteUser(userId);
  if (!deleted) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin delete account:', admin.email, '->', deleted.email);
  sendJson(res, 200, { ok: true, deletedEmail: deleted.email });
}

// ---------- admin training and customer feedback ----------
// Training holds only the signed-in admin's own training uploads.
// Customer feedback holds user reports and every non-training check.
// Separate lists, stats, labels, and exports keep the two apart.
const TRAINING_LABELS = ['correct', 'wrong', 'unsure', 'clear'];

async function handleAdminReview(req, res, url, scope) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const limit = Number.parseInt(url.searchParams.get('limit') || '100', 10);
  const filter = String(url.searchParams.get('filter') || 'all').toLowerCase();
  const capped = Number.isFinite(limit) ? limit : 100;
  const [checks, stats] = await Promise.all(scope === 'training'
    ? [store.listTrainingChecks(capped, filter, admin),
       store.trainingStats(admin)]
    : [store.listCustomerFeedbackChecks(capped, filter),
       store.customerFeedbackStats()]);
  sendJson(res, 200, { ok: true, scope, checks, stats });
}

async function handleAdminTraining(req, res, url) {
  return handleAdminReview(req, res, url, 'training');
}

async function handleAdminCustomerFeedback(req, res, url) {
  return handleAdminReview(req, res, url, 'customer');
}

async function handleAdminReviewFeedback(req, res, checkId, scope) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const label = String(body.label || '').trim().toLowerCase();
  if (!TRAINING_LABELS.includes(label)) {
    return sendJson(res, 400, {
      error: 'Label must be correct, wrong, unsure, or clear.',
    });
  }
  const note = String(body.note || '').trim().slice(0, 2000);
  const check = await store.setCheckFeedback(checkId, {
    label, note, reviewedBy: admin.email, scope, admin,
  });
  if (!check) return sendJson(res, 404, { error: 'Check not found.' });
  console.log('[nautilus] admin ' + scope + ' label:', admin.email,
    'check', check.id, label);
  sendJson(res, 200, {
    ok: true,
    scope,
    check,
    stats: scope === 'training'
      ? await store.trainingStats(admin)
      : await store.customerFeedbackStats(),
  });
}

async function handleAdminTrainingFeedback(req, res, checkId) {
  return handleAdminReviewFeedback(req, res, checkId, 'training');
}

async function handleAdminCustomerFeedbackLabel(req, res, checkId) {
  return handleAdminReviewFeedback(req, res, checkId, 'customer');
}

async function handleAdminClearMyTrainingChecks(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req).catch(() => ({}));
  if (body.confirm !== true) {
    return sendJson(res, 400, {
      error: 'Confirm clearing your training checks first.',
    });
  }
  const deleted = await store.clearMyTrainingChecks(admin);
  console.log('[nautilus] admin clear my training checks:', admin.email,
    'checks', deleted.deletedChecks, 'feedback', deleted.deletedFeedback);
  sendJson(res, 200, {
    ok: true,
    ...deleted,
    stats: await store.trainingStats(admin),
  });
}

// Admin training upload: Cameron labels his own photo before the check
// runs, so the verdict can be scored against known ground truth. The
// photo is checked in memory only and never stored. Source "training"
// is excluded from plan usage counting in lib/store.js, so these runs
// never consume the admin account's monthly checks.
const TRAINING_GROUND_TRUTHS = {
  real: 'likely_real',
  likely_real: 'likely_real',
  ai_generated: 'likely_ai_generated',
  likely_ai_generated: 'likely_ai_generated',
  generated: 'likely_ai_generated',
  ai_edited: 'likely_ai_edited',
  likely_ai_edited: 'likely_ai_edited',
  edited: 'likely_ai_edited',
};
const TRAINING_GROUND_TRUTH_NAMES = {
  real: 'Real',
  ai_generated: 'AI-generated',
  ai_edited: 'AI-edited',
};

async function handleAdminTrainingUpload(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const rawTruth = String(
    body.groundTruth || body.truth || body.expected || body.label || '')
    .trim().toLowerCase().replace(/[\s-]+/g, '_');
  const expectedVerdict = TRAINING_GROUND_TRUTHS[rawTruth];
  if (!expectedVerdict) {
    return sendJson(res, 400, {
      error: 'Label the photo first: real, ai_generated, or ai_edited.',
    });
  }
  const groundTruth = expectedVerdict.replace(/^likely_/, '');
  if (rateLimited('training-upload|' + admin.id, 60, ANALYZE_WINDOW_MS)) {
    return sendJson(res, 429, {
      error: 'Training upload limit reached for this hour. Try again later.',
    });
  }
  let image;
  try {
    image = normalizeBase64Image(body.imageBase64, body.mimeType);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
  body.imageBase64 = null; // free the duplicate multi-MB string
  const claimContext = String(body.claimContext || body.claim || '').slice(0, 500);
  const note = String(body.note || '').trim().slice(0, 2000);
  let result;
  try {
    result = await runAnalysis({
      ...image,
      claimContext,
      // Training photos are labeled test data: EXIF/screenshot and
      // web-match signals only, never reuse matching or indexing.
      photoSourceContext: {
        reuse: false,
        filename: String(body.fileName || body.filename || '').slice(0, 200),
      },
    });
  } catch (err) {
    const message = err.code === 'checker_not_configured'
      ? 'The checker is not configured yet (missing OPENAI_API_KEY on the server).'
      : err.message;
    return sendJson(res, err.status || 502, { error: message });
  }
  // Ground truth rides in result metadata so stats and exports keep it.
  // No photo bytes are stored anywhere.
  result.trainingGroundTruth = groundTruth;
  const outcome = result.verdict === expectedVerdict ? 'correct' : 'wrong';
  const saved = await store.addCheck({
    userId: admin.id,
    email: admin.email,
    verdict: result.verdict,
    risk: Number.isFinite(result.riskScore) ? Math.round(result.riskScore) : null,
    claimContext,
    result,
    source: 'training',
  });
  const check = await store.setCheckFeedback(saved.id, {
    label: outcome,
    note: ('Ground truth: ' + TRAINING_GROUND_TRUTH_NAMES[groundTruth] +
      '. Auto-labeled from admin training upload.' +
      (note ? ' ' + note : '')).slice(0, 2000),
    reviewedBy: admin.email,
    scope: 'training',
    admin,
  });
  console.log('[nautilus] admin training upload:', admin.email,
    'truth', groundTruth, 'verdict', result.verdict, outcome);
  sendJson(res, 201, {
    ok: true,
    result,
    check,
    groundTruth,
    expectedVerdict,
    outcome,
    usage: await usageFor(admin),
    stats: await store.trainingStats(admin),
  });
}

function csvCell(value) {
  let text = value == null ? '' : String(value);
  // Keep spreadsheet formula injection out of exported claim/note text.
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function trainingCsv(rows) {
  const headers = [
    'check_id', 'created_at', 'verdict', 'risk', 'source', 'ground_truth', 'ticket_id', 'ticket_url',
    'claim_context', 'summary', 'evidence', 'text_findings',
    'claim_region', 'recommended_next_step', 'provenance_detected',
    'provenance_method', 'photo_source_status', 'photo_reuse_match',
    'photo_reuse_scope', 'photo_web_status', 'photo_web_match',
    'photo_web_full_matches', 'photo_web_partial_matches',
    'photo_web_page_matches', 'screenshot_likely', 'feedback_label',
    'feedback_note',
    'feedback_source', 'user_feedback_label', 'user_feedback_note',
    'user_feedback_at', 'reviewed_at',
  ];
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push([
      row.checkId,
      row.createdAt,
      row.verdict,
      row.risk,
      row.source,
      row.groundTruth || '',
      row.ticketId,
      row.ticketUrl || '',
      row.claimContext,
      row.summary,
      (row.evidence || []).join(' | '),
      JSON.stringify(row.textFindings || []),
      row.claimRegion,
      row.recommendedNextStep,
      row.provenance ? row.provenance.detected : '',
      row.provenance ? row.provenance.method : '',
      row.photoSource ? row.photoSource.status : '',
      row.photoSource ? row.photoSource.reuseMatch : '',
      row.photoSource ? (row.photoSource.reuseScope || '') : '',
      row.photoSource ? (row.photoSource.webStatus || '') : '',
      row.photoSource ? (row.photoSource.webMatch || '') : '',
      row.photoSource ? (row.photoSource.webFullMatchCount || 0) : '',
      row.photoSource ? (row.photoSource.webPartialMatchCount || 0) : '',
      row.photoSource ? (row.photoSource.webPageMatchCount || 0) : '',
      row.photoSource ? row.photoSource.screenshotLikely : '',
      row.feedbackLabel,
      row.feedbackNote,
      row.feedbackSource || '',
      row.userFeedbackLabel || '',
      row.userFeedbackNote || '',
      row.userFeedbackAt || '',
      row.reviewedAt,
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

async function handleAdminReviewExport(req, res, url, scope) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const format = String(url.searchParams.get('format') || 'json').toLowerCase();
  if (!['json', 'csv'].includes(format)) {
    return sendJson(res, 400, { error: 'Format must be json or csv.' });
  }
  const rows = scope === 'training'
    ? await store.exportTrainingDataset(10000, admin)
    : await store.exportCustomerFeedbackDataset(10000);
  const stamp = new Date().toISOString().slice(0, 10);
  const base = scope === 'training'
    ? 'nautilus-training-' : 'nautilus-customer-feedback-';
  if (format === 'csv') {
    const body = trainingCsv(rows);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Content-Disposition':
        'attachment; filename="' + base + stamp + '.csv"',
      'Cache-Control': 'no-store',
    });
    return res.end(body);
  }
  const body = JSON.stringify({
    exportedAt: new Date().toISOString(),
    scope,
    count: rows.length,
    note: 'Labeled check metadata only. Nautilus does not store photos.',
    checks: rows,
  }, null, 2);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Content-Disposition':
      'attachment; filename="' + base + stamp + '.json"',
    'Cache-Control': 'no-store',
  });
  return res.end(body);
}

async function handleAdminTrainingExport(req, res, url) {
  return handleAdminReviewExport(req, res, url, 'training');
}

async function handleAdminCustomerFeedbackExport(req, res, url) {
  return handleAdminReviewExport(req, res, url, 'customer');
}

const PAGES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  // Marketing page for signed-in users, who are redirected away
  // from / (see below). Same page, no redirect.
  '/preview': 'index.html',
  '/login': 'login.html',
  '/signup': 'signup.html',
  '/dashboard': 'dashboard.html',
  '/admin': 'admin.html',
  '/reset-password': 'reset-password.html',
  '/forgot-password': 'forgot-password.html',
  '/verify-email': 'verify-email.html',
  '/accept-invite': 'accept-invite.html',
  '/plans': 'plans.html',
  '/compare': 'plans.html',
  '/terms': 'terms.html',
  '/privacy': 'privacy.html',
  '/refunds': 'refunds.html',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    await storeReady;
    // Canonical host: www and the apex would otherwise hold separate
    // session cookies, which reads as being logged out.
    if ((req.headers.host || '').toLowerCase() === 'www.nautiluscx.com') {
      res.writeHead(301, { Location: 'https://nautiluscx.com' + req.url });
      return res.end();
    }
    if (requestHost(req) === 'www.' + APP_HOST) {
      res.writeHead(301, { Location: 'https://' + APP_HOST + req.url });
      return res.end();
    }
    // Host split for pages. APIs stay reachable on both hosts (Stripe
    // webhook, Gorgias, and the public API are configured against the
    // marketing/onrender origin and must not break); the host-only
    // session cookie is what keeps accounts on the app host.
    if (req.method === 'GET' && isMarketingHost(req) &&
        ACCOUNT_PAGES.has(url.pathname)) {
      res.writeHead(302, {
        Location: 'https://' + APP_HOST + req.url,
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    if (req.method === 'GET' && isAppHost(req) &&
        (url.pathname === '/' || url.pathname === '/index.html' ||
         url.pathname === '/preview')) {
      const user = await currentUser(req);
      res.writeHead(302, {
        Location: user ? (isAdmin(user) ? '/admin' : '/dashboard') : '/login',
        'Cache-Control': 'no-store',
        Vary: 'Cookie',
      });
      return res.end();
    }
    if (req.method === 'GET' &&
        (url.pathname === '/api/auth/me' || url.pathname === '/api/dashboard' ||
         url.pathname.startsWith('/api/admin/') || PAGES[url.pathname])) {
      await renewSessionIfNeeded(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'nautilus',
        checkerConfigured: checkerConfigured(),
        billingConfigured: stripe.billingConfigured(),
        webMatchConfigured: googleVision.googleVisionConfigured(),
        ...emailLib.publicEmailConfig(),
        storage: process.env.DATABASE_URL ? 'postgres' : 'file',
        appSubdomainLive: appSubdomainLive(),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/unlock') return await handleUnlock(req, res);
    if (req.method === 'POST' && url.pathname === '/api/waitlist') return await handleWaitlist(req, res);
    if (req.method === 'POST' && url.pathname === '/api/analyze') return await handleAnalyze(req, res);
    if (req.method === 'GET' && url.pathname === '/api/keys') return await handleListKeys(req, res);
    if (req.method === 'POST' && url.pathname === '/api/keys') return await handleCreateKey(req, res);
    const keyMatch = url.pathname.match(/^\/api\/keys\/([^/]+)(?:\/(revoke))?$/);
    if (keyMatch && (req.method === 'DELETE' || (req.method === 'POST' && keyMatch[2] === 'revoke'))) {
      return await handleRevokeKey(req, res, decodeURIComponent(keyMatch[1]));
    }
    if (req.method === 'GET' && url.pathname === '/api/integrations/gorgias') return await handleGetGorgiasConnection(req, res);
    if (req.method === 'POST' && url.pathname === '/api/integrations/gorgias') return await handleSaveGorgiasConnection(req, res);
    if (req.method === 'DELETE' && url.pathname === '/api/integrations/gorgias') return await handleDeleteGorgiasConnection(req, res);
    if (req.method === 'POST' && url.pathname === '/api/integrations/gorgias/test') return await handleTestGorgiasConnection(req, res);
    if (req.method === 'POST' && url.pathname === '/api/v1/check') return await handleApiCheck(req, res, 'api');
    if (req.method === 'POST' && url.pathname === '/api/v1/gorgias/check') return await handleApiCheck(req, res, 'gorgias');
    if (req.method === 'POST' && url.pathname === '/api/auth/signup') return await handleSignup(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/login') return await handleLogin(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/login/2fa') return await handleLoginTwoFactor(req, res);
    if (req.method === 'POST' && url.pathname === '/api/account/2fa/setup') return await handleTwoFactorSetup(req, res);
    if (req.method === 'POST' && url.pathname === '/api/account/2fa/enable') return await handleTwoFactorEnable(req, res);
    if (req.method === 'POST' && url.pathname === '/api/account/2fa/disable') return await handleTwoFactorDisable(req, res);
    if (req.method === 'POST' && url.pathname === '/api/account/2fa/recovery-codes') return await handleTwoFactorRecoveryCodes(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') return await handleLogout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/forgot-password') return await handleForgotPassword(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/reset-password') return await handleResetPassword(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/verify-email') return await handleVerifyEmail(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/resend-verification') return await handleResendVerification(req, res);
    if (req.method === 'GET' && url.pathname === '/api/auth/me') return await handleMe(req, res);
    if (req.method === 'GET' && url.pathname === '/api/dashboard') return await handleDashboard(req, res);
    if (req.method === 'POST' && url.pathname === '/api/account/profile') return await handleUpdateProfile(req, res);
    if (req.method === 'POST' && url.pathname === '/api/account/notifications') return await handleUpdateNotifications(req, res);
    if (req.method === 'GET' && url.pathname === '/api/team') return await handleGetTeam(req, res);
    if (req.method === 'POST' && url.pathname === '/api/team/invites') return await handleCreateTeamInvite(req, res);
    if (req.method === 'GET' && url.pathname === '/api/team/invite') return await handleTeamInvitePreview(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/team/accept') return await handleAcceptTeamInvite(req, res);
    if (req.method === 'POST' && url.pathname === '/api/team/leave') return await handleLeaveTeam(req, res);
    const teamInviteMatch = url.pathname.match(/^\/api\/team\/invites\/([^/]+)(?:\/(resend))?$/);
    if (teamInviteMatch && req.method === 'POST' && teamInviteMatch[2] === 'resend') {
      return await handleResendTeamInvite(req, res, decodeURIComponent(teamInviteMatch[1]));
    }
    if (teamInviteMatch && req.method === 'DELETE' && !teamInviteMatch[2]) {
      return await handleDeleteTeamInvite(req, res, decodeURIComponent(teamInviteMatch[1]));
    }
    const teamMemberMatch = url.pathname.match(/^\/api\/team\/members\/([^/]+)\/(role|remove)$/);
    if (teamMemberMatch && req.method === 'POST' && teamMemberMatch[2] === 'role') {
      return await handleTeamMemberRole(req, res, decodeURIComponent(teamMemberMatch[1]));
    }
    if (teamMemberMatch && req.method === 'POST' && teamMemberMatch[2] === 'remove') {
      return await handleRemoveTeamMember(req, res, decodeURIComponent(teamMemberMatch[1]));
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/notifications') return await handleAdminUpdateNotifications(req, res);
    const checkFeedbackMatch = url.pathname.match(/^\/api\/checks\/([^/]+)\/feedback$/);
    if (checkFeedbackMatch && req.method === 'POST') {
      return await handleCheckFeedback(
        req, res, decodeURIComponent(checkFeedbackMatch[1]));
    }
    if (req.method === 'GET' && url.pathname === '/api/pricing') {
      return sendJson(res, 200,
        { ok: true, pricing: await stripe.getPricing(store) },
        { 'Cache-Control': 'no-store' });
    }
    if (req.method === 'POST' && url.pathname === '/api/billing/checkout') return await handleBillingCheckout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/billing/portal') return await handleBillingPortal(req, res);
    if (req.method === 'POST' && url.pathname === '/api/stripe/webhook') return await handleStripeWebhook(req, res);
    if (req.method === 'GET' && url.pathname === '/api/admin/overview') return await handleAdminOverview(req, res, url);
    if (req.method === 'GET' && url.pathname === '/api/admin/pricing') return await handleAdminPricing(req, res);
    if (req.method === 'POST' && url.pathname === '/api/admin/pricing') return await handleAdminPricingSave(req, res);
    if (req.method === 'GET' && url.pathname === '/api/admin/email') return await handleAdminEmail(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/admin/email/test') return await handleAdminEmailTest(req, res);
    const adminEmailPreviewMatch = url.pathname.match(/^\/api\/admin\/email\/templates\/([^/]+)\/preview$/);
    if (adminEmailPreviewMatch && req.method === 'GET') {
      return await handleAdminEmailPreview(
        req, res, decodeURIComponent(adminEmailPreviewMatch[1]));
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/training') return await handleAdminTraining(req, res, url);
    if (req.method === 'GET' && url.pathname === '/api/admin/training/export') return await handleAdminTrainingExport(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/admin/training/clear-my-training-checks') return await handleAdminClearMyTrainingChecks(req, res);
    if (req.method === 'POST' && url.pathname === '/api/admin/training/upload') return await handleAdminTrainingUpload(req, res);
    const adminTrainingMatch = url.pathname.match(/^\/api\/admin\/training\/([^/]+)\/feedback$/);
    if (adminTrainingMatch && req.method === 'POST') {
      return await handleAdminTrainingFeedback(
        req, res, decodeURIComponent(adminTrainingMatch[1]));
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/customer-feedback') return await handleAdminCustomerFeedback(req, res, url);
    if (req.method === 'GET' && url.pathname === '/api/admin/customer-feedback/export') return await handleAdminCustomerFeedbackExport(req, res, url);
    const adminCustomerMatch = url.pathname.match(/^\/api\/admin\/customer-feedback\/([^/]+)\/feedback$/);
    if (adminCustomerMatch && req.method === 'POST') {
      return await handleAdminCustomerFeedbackLabel(
        req, res, decodeURIComponent(adminCustomerMatch[1]));
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/users') return await handleAdminCreateUser(req, res);
    const adminUserMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)(?:\/(plan|scale|suspend|reset-usage|notes|profile|password-reset|reset-2fa|delete))?$/);
    if (adminUserMatch) {
      const targetId = decodeURIComponent(adminUserMatch[1]);
      const action = adminUserMatch[2] || null;
      if (req.method === 'GET' && !action) return await handleAdminUserDetail(req, res, targetId);
      if (req.method === 'POST' && action === 'plan') return await handleAdminSetPlan(req, res, targetId);
      if (req.method === 'POST' && action === 'scale') return await handleAdminScale(req, res, targetId);
      if (req.method === 'POST' && action === 'suspend') return await handleAdminSuspend(req, res, targetId);
      if (req.method === 'POST' && action === 'reset-usage') return await handleAdminResetUsage(req, res, targetId);
      if (req.method === 'POST' && action === 'notes') return await handleAdminNotes(req, res, targetId);
      if (req.method === 'POST' && action === 'profile') return await handleAdminUpdateProfile(req, res, targetId);
      if (req.method === 'POST' && action === 'password-reset') return await handleAdminPasswordReset(req, res, targetId);
      if (req.method === 'POST' && action === 'reset-2fa') return await handleAdminResetTwoFactor(req, res, targetId);
      if (req.method === 'POST' && action === 'delete') return await handleAdminDeleteUser(req, res, targetId);
    }
    if (req.method === 'GET' && url.pathname === '/admin') {
      const user = await currentUser(req);
      if (!isAdmin(user)) {
        res.writeHead(302, { Location: '/dashboard' });
        return res.end();
      }
    }
    // Signed-in users do not see the marketing site. The homepage
    // sends customers to their dashboard and admins to the admin
    // dashboard; anonymous visitors still get the marketing page.
    // 302 (not 301) because the destination depends on auth state.
    // /preview (and ?preview=1 here) is the deliberate exception:
    // signed-in users can view the marketing page there.
    if (req.method === 'GET' && !isMarketingHost(req) &&
        (url.pathname === '/' || url.pathname === '/index.html') &&
        url.searchParams.get('preview') !== '1') {
      const user = await currentUser(req);
      if (user) {
        res.writeHead(302, {
          Location: isAdmin(user) ? '/admin' : '/dashboard',
          'Cache-Control': 'no-store',
          Vary: 'Cookie',
        });
        return res.end();
      }
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/assets/')) {
      const ASSET_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
      const type = ASSET_TYPES[path.extname(url.pathname).toLowerCase()];
      const filePath = path.join(PUBLIC_DIR, 'assets', path.basename(url.pathname));
      if (!type || !fs.existsSync(filePath)) { sendJson(res, 404, { error: 'Not found' }); return; }
      const data = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(req.method === 'HEAD' ? undefined : data);
    }
    if (req.method === 'GET' && PAGES[url.pathname]) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, PAGES[url.pathname]));
      const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length };
      // The homepage response depends on the session cookie (marketing
      // page vs redirect), so it must never be served from cache.
      if (url.pathname === '/' || url.pathname === '/index.html' ||
          url.pathname === '/preview') {
        headers['Cache-Control'] = 'no-store';
        headers.Vary = 'Cookie';
      }
      res.writeHead(200, headers);
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (!err.status) console.error('[nautilus]', err);
    if (!res.headersSent && !res.destroyed) {
      try {
        sendJson(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
      } catch { /* socket already gone */ }
    }
  }
});

server.listen(PORT, () => console.log('[nautilus] listening on port', PORT,
  process.env.DATABASE_URL ? '(postgres)' : '(file store)'));
