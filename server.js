// Nautilus — standalone server. Zero dependencies, Node built-ins only.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // ~8MB decoded
const MAX_BODY_BYTES = 12 * 1024 * 1024; // base64 overhead + JSON
const ANALYZE_LIMIT = 10; // per email+IP per hour
const ANALYZE_WINDOW_MS = 60 * 60 * 1000;

// ---------- storage (JSON file; ephemeral on Render free tier — see README) ----------
function loadStore() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return { unlocks: parsed.unlocks || [], waitlist: parsed.waitlist || [] };
  } catch {
    return { unlocks: [], waitlist: [] };
  }
}
function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STORE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, STORE_FILE);
}
let store = loadStore();

// ---------- helpers ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();
const isUnlocked = (email) =>
  store.unlocks.some((u) => u.email === email) ||
  store.waitlist.some((w) => w.email === email);

const rateBuckets = new Map();
function rateLimited(key) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < ANALYZE_WINDOW_MS);
  if (hits.length >= ANALYZE_LIMIT) return true;
  hits.push(now);
  rateBuckets.set(key, hits);
  return false;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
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
  const alreadyKnown = isUnlocked(email);
  if (!alreadyKnown) {
    store.unlocks.push({ email, source: 'demo-unlock', at: new Date().toISOString() });
    saveStore(store);
    console.log('[nautilus] demo unlock:', email);
  }
  sendJson(res, 200, { ok: true, alreadyKnown });
}

async function handleWaitlist(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'Enter a valid work email.' });
  const crm = String(body.crm || '').slice(0, 60);
  const name = String(body.name || '').trim().slice(0, 120);
  const company = String(body.company || '').trim().slice(0, 120);
  const teamSize = String(body.teamSize || '').trim().slice(0, 40);
  const existing = store.waitlist.find((w) => w.email === email);
  if (existing) {
    if (crm) existing.crm = crm;
    if (name) existing.name = name;
    if (company) existing.company = company;
    if (teamSize) existing.teamSize = teamSize;
    saveStore(store);
    console.log('[nautilus] waitlist update:', email, crm);
    return sendJson(res, 200, { ok: true, alreadyKnown: true });
  }
  // Upgrade a demo unlock to a full waitlist entry.
  store.unlocks = store.unlocks.filter((u) => u.email !== email);
  store.waitlist.push({ email, name, company, teamSize, crm, source: 'waitlist', at: new Date().toISOString() });
  saveStore(store);
  console.log('[nautilus] waitlist signup:', email, crm);
  sendJson(res, 200, { ok: true, alreadyKnown: false });
}

async function handleAnalyze(req, res) {
  const body = await readBody(req);
  const email = normEmail(body.email);
  if (!EMAIL_RE.test(email) || !isUnlocked(email)) {
    return sendJson(res, 403, { error: 'Enter your email to unlock the demo before checking a photo.' });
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
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (rateLimited(email + '|' + ip)) {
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
  sendJson(res, 200, { ok: true, result });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'nautilus', checkerConfigured: Boolean(process.env.OPENAI_API_KEY) });
    }
    if (req.method === 'POST' && url.pathname === '/api/unlock') return await handleUnlock(req, res);
    if (req.method === 'POST' && url.pathname === '/api/waitlist') return await handleWaitlist(req, res);
    if (req.method === 'POST' && url.pathname === '/api/analyze') return await handleAnalyze(req, res);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(INDEX_FILE);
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

server.listen(PORT, () => console.log('[nautilus] listening on port', PORT));
