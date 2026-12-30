// Nautilus — standalone server. One dependency (pg) when DATABASE_URL is set;
// otherwise a JSON file store with the same interface (see lib/store.js).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createStore } = require('./lib/store');
const auth = require('./lib/auth');
const stripe = require('./lib/stripe');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // ~8MB decoded
const MAX_BODY_BYTES = 12 * 1024 * 1024; // base64 overhead + JSON
const ANALYZE_LIMIT = 10; // per email+IP per hour (anonymous demo)
const ANALYZE_WINDOW_MS = 60 * 60 * 1000;
const LOGIN_LIMIT = 10; // per email+IP per 15 minutes
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const store = createStore();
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
function rateLimited(key, limit = ANALYZE_LIMIT, windowMs = ANALYZE_WINDOW_MS) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) { rateBuckets.set(key, hits); return true; }
  hits.push(now);
  rateBuckets.set(key, hits);
  return false;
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

function publicUser(user) {
  return {
    id: user.id,
    isAdmin: isAdmin(user),
    email: user.email,
    name: user.name,
    company: user.company,
    plan: user.plan,
    checksLimit: user.checksLimit,
    subscriptionStatus: user.subscriptionStatus || null,
    currentPeriodEnd: user.currentPeriodEnd || null,
    hasBillingAccount: Boolean(user.stripeCustomerId),
    createdAt: user.createdAt,
  };
}

async function usageFor(user) {
  const used = await store.countChecksThisMonth(user.id);
  return {
    plan: user.plan,
    used,
    limit: user.checksLimit,
    remaining: Math.max(0, user.checksLimit - used),
  };
}

async function currentUser(req) {
  const token = auth.parseCookies(req)[auth.SESSION_COOKIE];
  if (!token) return null;
  const user = await store.getSessionUser(auth.hashToken(token));
  // Suspended accounts lose access immediately, existing sessions included.
  if (user && user.isSuspended) return null;
  return user;
}

async function startSession(req, res, user, status = 200) {
  const token = auth.newSessionToken();
  await store.createSession(auth.hashToken(token), user.id, auth.sessionExpiry());
  sendJson(res, status, { ok: true, user: publicUser(user) },
    { 'Set-Cookie': auth.sessionCookie(req, token) });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// Raw body for Stripe webhooks: signature verification needs exact bytes.
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const appOrigin = (req) =>
  (process.env.APP_URL || '').replace(/\/$/, '') ||
  ((req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() + '://' + req.headers.host);

// ---------- detector prompt (evidence-first) ----------
const SYSTEM_PROMPT = `You are Nautilus, a forensic photo checker for customer-experience teams. Customers submit photos to support claims (damage, defects, wrong item, spills). Some photos are genuine, some are fully AI-generated, and some are genuine photos AI-edited to fake damage or defects. Your job is evidence-first analysis, not a gut call.

Work through the image in this order and record evidence before reaching a verdict:
1. TEXT TRANSCRIPTION: Transcribe every visible piece of text glyph-by-glyph, noting its location and orientation (normal, rotated, mirrored/reversed). Garbled, melted, nonsense, or mirror-reversed printed text is a STRONG sign of AI generation or editing — real printed packaging, labels, seals, and documents do not contain reversed or gibberish lettering. A phone camera does not mirror printed text in a normal photo.
2. TEXT MIX: If some text is perfectly legible while other text in the same image is garbled or reversed, that mix implies AI EDITING of a genuine photo (the real parts stayed real; the edited region introduced fake text), rather than full generation.
3. CLAIM REGION: Identify the region the claim is about (the damage, spill, defect, or item named in the claim context, or the most claim-relevant area if none is given). Assess it closely: does the damage interact physically with its surroundings (shadows, reflections, perspective, texture continuity, edges)? Inpainted damage often sits on top of the scene rather than in it.
4. SCENE CONSISTENCY: Check small objects, hands/fingers if present, repeated patterns, straight edges, lighting direction, reflections, and background detail for warping, duplication, or melting.
5. VERDICT: Choose exactly one:
   - "likely_real": no meaningful AI signs found.
   - "likely_ai_generated": the whole image appears synthesized.
   - "likely_ai_edited": a genuine base photo with AI-altered regions (e.g. fake damage added).
   - "uncertain": evidence is mixed or insufficient.
   Garbled or mirror-reversed text rules out "likely_real". Do not rationalize reversed print as a flipped seal, sticker, or reflection unless there is clear physical evidence for that explanation.
6. RISK SCORE: 0-100, the probability the photo is AI-generated or AI-edited. Garbled/reversed text should push this to at least 70. A clean genuine photo should score under 20.

This is decision support, not proof. Be specific and cite what you actually see; never invent text or objects that are not in the image.

Respond with ONLY a JSON object in exactly this shape:
{
  "verdict": "likely_real" | "likely_ai_generated" | "likely_ai_edited" | "uncertain",
  "riskScore": <integer 0-100>,
  "summary": "<one or two plain sentences>",
  "textFindings": [{"text": "<transcription>", "location": "<where>", "orientation": "normal|rotated|mirrored|garbled", "note": "<why it matters>"}],
  "claimRegion": "<assessment of the claim/damage region>",
  "evidenceSignals": ["<specific signal>", "..."],
  "areasToZoom": ["<region worth a closer look>", "..."],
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
  return startSession(req, res, user, 201);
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
  if (user.isSuspended) {
    return sendJson(res, 403, { error: 'This account is suspended. Contact support to restore access.' });
  }
  return startSession(req, res, user);
}

async function handleLogout(req, res) {
  const token = auth.parseCookies(req)[auth.SESSION_COOKIE];
  if (token) await store.deleteSession(auth.hashToken(token));
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearSessionCookie(req) });
}

// Admin-generated reset links (no email service): token is single-use,
// hashed at rest, 1h expiry. Success invalidates all existing sessions.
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

async function handleDashboard(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to see your dashboard.' });
  const [usage, checks] = await Promise.all([
    usageFor(user),
    store.listChecks(user.id, 50),
  ]);
  sendJson(res, 200, {
    ok: true,
    user: publicUser(user),
    usage,
    checks,
    checkerConfigured: Boolean(process.env.OPENAI_API_KEY),
    billingConfigured: stripe.billingConfigured(),
  });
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
      return sendJson(res, 429, {
        error: 'You have used all ' + usage.limit + ' checks on your ' + usage.plan +
          ' plan this month. Your limit resets next month — contact us to move up a plan sooner.',
        usage,
      });
    }
  }
  let imageBase64 = String(body.imageBase64 || '');
  let mimeType = String(body.mimeType || 'image/jpeg');
  const dataUrlMatch = imageBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/s);
  if (dataUrlMatch) { mimeType = dataUrlMatch[1]; imageBase64 = dataUrlMatch[2]; }
  if (!imageBase64) return sendJson(res, 400, { error: 'No image provided.' });
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mimeType)) {
    return sendJson(res, 400, { error: 'Use a JPEG, PNG, WebP, or GIF image.' });
  }
  const approxBytes = Math.floor((imageBase64.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES) {
    return sendJson(res, 413, { error: 'Image is too large. Keep it under about 8MB.' });
  }
  if (!user && rateLimited(email + '|' + clientIp(req))) {
    return sendJson(res, 429, { error: 'Demo limit reached for now. Try again in an hour, or join the waitlist.' });
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return sendJson(res, 503, { error: 'The demo checker is not configured yet (missing OPENAI_API_KEY on the server).' });
  }
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const claimContext = String(body.claimContext || '').slice(0, 500);

  let upstream;
  try {
    upstream = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Claim context from the customer: ' + (claimContext || '(none provided)') + '\nAnalyze this claim photo evidence-first and return the JSON object.' },
              { type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + imageBase64, detail: 'high' } },
            ],
          },
        ],
      }),
    });
  } catch (err) {
    console.error('[nautilus] OpenAI request failed:', err.message);
    return sendJson(res, 502, { error: 'Could not reach the analysis service. Try again in a moment.' });
  }
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    console.error('[nautilus] OpenAI error', upstream.status, detail.slice(0, 500));
    return sendJson(res, 502, { error: 'The analysis service returned an error. Try again in a moment.' });
  }
  const data = await upstream.json();
  let result;
  try {
    result = JSON.parse(data.choices[0].message.content);
  } catch {
    return sendJson(res, 502, { error: 'The analysis came back unreadable. Try again.' });
  }
  console.log('[nautilus] analyze:', email, result.verdict, result.riskScore);
  const check = await store.addCheck({
    userId: user ? user.id : null,
    email,
    verdict: result.verdict,
    risk: Number.isFinite(result.riskScore) ? Math.round(result.riskScore) : null,
    claimContext,
    result,
  });
  const payload = { ok: true, result, check };
  if (user) payload.usage = await usageFor(user);
  sendJson(res, 200, payload);
}

// ---------- billing (Stripe) ----------
const billingNotConfigured = (res) =>
  sendJson(res, 503, { error: 'Billing is not configured yet. Check back soon.' });

async function handleBillingCheckout(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Log in to upgrade.' });
  if (!stripe.billingConfigured()) return billingNotConfigured(res);
  const body = await readBody(req);
  const plan = String(body.plan || '').toLowerCase();
  if (plan !== 'starter' && plan !== 'growth') {
    return sendJson(res, 400, { error: 'Choose the Starter or Growth plan. Scale is custom — contact us.' });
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
  const origin = appOrigin(req);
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
  if (!stripe.billingConfigured()) return billingNotConfigured(res);
  await readBody(req).catch(() => ({})); // drain body if any
  if (!user.stripeCustomerId) {
    return sendJson(res, 400, { error: 'No billing account yet. Upgrade to a paid plan first.' });
  }
  const session = await stripe.stripeRequest('POST', '/v1/billing_portal/sessions', {
    customer: user.stripeCustomerId,
    return_url: appOrigin(req) + '/dashboard',
  });
  sendJson(res, 200, { ok: true, url: session.url });
}

// Apply a Stripe subscription object to its user. Active/trialing (and
// past_due, while Stripe retries the card) keep the paid plan; canceled /
// unpaid / incomplete_expired drop to the free tier (20 checks/mo).
async function applySubscription(sub) {
  if (!sub) return;
  const meta = sub.metadata || {};
  let user = null;
  if (meta.user_id) user = await store.getUserById(meta.user_id);
  if (!user) user = await store.getUserByStripeSubscriptionId(sub.id);
  if (!user && sub.customer) user = await store.getUserByStripeCustomerId(sub.customer);
  if (!user) { console.log('[nautilus] webhook: no user for subscription', sub.id); return; }
  let plan = meta.plan;
  if (plan !== 'starter' && plan !== 'growth') {
    const priceId = sub.items && sub.items.data && sub.items.data[0] &&
      sub.items.data[0].price && sub.items.data[0].price.id;
    plan = await stripe.planForPriceId(store, priceId);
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
    fields.checksLimit = stripe.PLANS[plan].checksLimit;
  } else if (['canceled', 'unpaid', 'incomplete_expired'].includes(status)) {
    fields.plan = 'free';
    fields.checksLimit = stripe.PLANS.free.checksLimit;
    if (status === 'canceled') fields.stripeSubscriptionId = null;
  }
  await store.updateUserBilling(user.id, fields);
  console.log('[nautilus] billing:', user.email, 'plan', fields.plan || user.plan, 'status', status);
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
        if (obj.subscription && stripe.billingConfigured()) {
          const sub = await stripe.stripeRequest('GET', '/v1/subscriptions/' + obj.subscription);
          if (!sub.metadata || !sub.metadata.user_id) {
            sub.metadata = { ...(sub.metadata || {}), user_id: userId, plan: obj.metadata && obj.metadata.plan };
          }
          await applySubscription(sub);
        } else if (userId && obj.metadata && stripe.PLANS[obj.metadata.plan]) {
          const plan = obj.metadata.plan;
          await store.updateUserBilling(userId, {
            plan, checksLimit: stripe.PLANS[plan].checksLimit, subscriptionStatus: 'active',
          });
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await applySubscription(obj);
        break;
      case 'invoice.payment_failed': {
        const user = await store.getUserByStripeCustomerId(obj.customer);
        if (user) {
          await store.updateUserBilling(user.id, { subscriptionStatus: 'past_due' });
          console.log('[nautilus] billing: payment failed for', user.email);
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
  sendJson(res, 200, {
    ok: true,
    ...overview,
    totals: {
      ...overview.totals,
      checkerConfigured: Boolean(process.env.OPENAI_API_KEY),
      billingConfigured: stripe.billingConfigured(),
    },
  });
}

async function handleAdminSetPlan(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const body = await readBody(req);
  const plan = String(body.plan || '').toLowerCase();
  if (!stripe.PLANS[plan]) {
    return sendJson(res, 400, { error: 'Plan must be free, starter, or growth.' });
  }
  const user = await store.setUserPlan(userId, plan, stripe.PLANS[plan].checksLimit);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin plan override:', admin.email, 'set', user.email,
    'to', plan, '(' + stripe.PLANS[plan].checksLimit + ' checks/mo)');
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

// Full customer record for the admin detail panel. Admin notes and Stripe
// IDs are included here only — never in publicUser.
function adminUserDetail(detail) {
  const u = detail.user;
  return {
    id: u.id, name: u.name, company: u.company, email: u.email,
    plan: u.plan, checksLimit: u.checksLimit,
    subscriptionStatus: u.subscriptionStatus,
    currentPeriodEnd: u.currentPeriodEnd,
    stripeCustomerId: u.stripeCustomerId,
    stripeSubscriptionId: u.stripeSubscriptionId,
    isSuspended: u.isSuspended,
    isAdmin: isAdmin(u),
    adminNotes: u.adminNotes || '',
    usageResetAt: u.usageResetAt || null,
    usageThisMonth: detail.usageThisMonth,
    checksAllTime: detail.checksAllTime,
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
  const user = await store.resetUserUsage(userId);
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

async function handleAdminPasswordReset(req, res, userId) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  await readBody(req).catch(() => ({}));
  const token = auth.newSessionToken();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
  const user = await store.createPasswordReset(userId, auth.hashToken(token), expiresAt);
  if (!user) return sendJson(res, 404, { error: 'User not found.' });
  console.log('[nautilus] admin password-reset link generated:', admin.email, '->', user.email);
  // The raw token is returned to the admin exactly once, to copy/send
  // manually — there is no email service wired up yet.
  sendJson(res, 200, {
    ok: true,
    resetUrl: appOrigin(req) + '/reset-password?token=' + encodeURIComponent(token),
    expiresAt: expiresAt.toISOString(),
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

const PAGES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/login': 'login.html',
  '/signup': 'signup.html',
  '/dashboard': 'dashboard.html',
  '/admin': 'admin.html',
  '/reset-password': 'reset-password.html',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    await storeReady;
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'nautilus',
        checkerConfigured: Boolean(process.env.OPENAI_API_KEY),
        billingConfigured: stripe.billingConfigured(),
        storage: process.env.DATABASE_URL ? 'postgres' : 'file',
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/unlock') return await handleUnlock(req, res);
    if (req.method === 'POST' && url.pathname === '/api/waitlist') return await handleWaitlist(req, res);
    if (req.method === 'POST' && url.pathname === '/api/analyze') return await handleAnalyze(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/signup') return await handleSignup(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/login') return await handleLogin(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') return await handleLogout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/reset-password') return await handleResetPassword(req, res);
    if (req.method === 'GET' && url.pathname === '/api/auth/me') return await handleMe(req, res);
    if (req.method === 'GET' && url.pathname === '/api/dashboard') return await handleDashboard(req, res);
    if (req.method === 'POST' && url.pathname === '/api/billing/checkout') return await handleBillingCheckout(req, res);
    if (req.method === 'POST' && url.pathname === '/api/billing/portal') return await handleBillingPortal(req, res);
    if (req.method === 'POST' && url.pathname === '/api/stripe/webhook') return await handleStripeWebhook(req, res);
    if (req.method === 'GET' && url.pathname === '/api/admin/overview') return await handleAdminOverview(req, res, url);
    const adminUserMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)(?:\/(plan|suspend|reset-usage|notes|password-reset|delete))?$/);
    if (adminUserMatch) {
      const targetId = decodeURIComponent(adminUserMatch[1]);
      const action = adminUserMatch[2] || null;
      if (req.method === 'GET' && !action) return await handleAdminUserDetail(req, res, targetId);
      if (req.method === 'POST' && action === 'plan') return await handleAdminSetPlan(req, res, targetId);
      if (req.method === 'POST' && action === 'suspend') return await handleAdminSuspend(req, res, targetId);
      if (req.method === 'POST' && action === 'reset-usage') return await handleAdminResetUsage(req, res, targetId);
      if (req.method === 'POST' && action === 'notes') return await handleAdminNotes(req, res, targetId);
      if (req.method === 'POST' && action === 'password-reset') return await handleAdminPasswordReset(req, res, targetId);
      if (req.method === 'POST' && action === 'delete') return await handleAdminDeleteUser(req, res, targetId);
    }
    if (req.method === 'GET' && url.pathname === '/admin') {
      const user = await currentUser(req);
      if (!isAdmin(user)) {
        res.writeHead(302, { Location: '/dashboard' });
        return res.end();
      }
    }
    if (req.method === 'GET' && PAGES[url.pathname]) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, PAGES[url.pathname]));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length });
      return res.end(html);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
    if (!err.status) console.error('[nautilus]', err);
  }
});

server.listen(PORT, () => console.log('[nautilus] listening on port', PORT,
  process.env.DATABASE_URL ? '(postgres)' : '(file store)'));
