// Nautilus — standalone server. One dependency (pg) when DATABASE_URL is set;
// otherwise a JSON file store with the same interface (see lib/store.js).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createStore } = require('./lib/store');
const auth = require('./lib/auth');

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

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    company: user.company,
    plan: user.plan,
    checksLimit: user.checksLimit,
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
  return store.getSessionUser(auth.hashToken(token));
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
  return startSession(req, res, user);
}

async function handleLogout(req, res) {
  const token = auth.parseCookies(req)[auth.SESSION_COOKIE];
  if (token) await store.deleteSession(auth.hashToken(token));
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearSessionCookie(req) });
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

const PAGES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/login': 'login.html',
  '/signup': 'signup.html',
  '/dashboard': 'dashboard.html',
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
        storage: process.env.DATABASE_URL ? 'postgres' : 'file',
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/unlock') return await handleUnlock(req, res);
    if (req.method === 'POST' && url.pathname === '/api/waitlist') return await handleWaitlist(req, res);
    if (req.method === 'POST' && url.pathname === '/api/analyze') return await handleAnalyze(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/signup') return await handleSignup(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/login') return await handleLogin(req, res);
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') return await handleLogout(req, res);
    if (req.method === 'GET' && url.pathname === '/api/auth/me') return await handleMe(req, res);
    if (req.method === 'GET' && url.pathname === '/api/dashboard') return await handleDashboard(req, res);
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
