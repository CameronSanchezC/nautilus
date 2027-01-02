// Gorgias pull integration tests. Run: node --test tests/gorgias.test.js
// Everything is mocked locally: Gorgias REST API, the photo download, and
// the OpenAI checker. No live Gorgias or OpenAI calls.
process.env.NODE_ENV = 'test';
process.env.INTEGRATION_SECRET_KEY = 'test-integration-secret';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const gorgias = require('../lib/gorgias');
const { enableAuthenticator, fetchCall } = require('./helpers/two-factor');

test('secret encryption round-trips and ciphertext hides the key', () => {
  const stored = gorgias.encryptSecret('gorgias-key-abcdef1234');
  assert.ok(!stored.includes('gorgias-key'));
  assert.strictEqual(gorgias.decryptSecret(stored), 'gorgias-key-abcdef1234');
  assert.throws(() => gorgias.decryptSecret('v1:bad:bad:bad'),
    /could not be read/);
});

test('subdomain normalization accepts paste shapes, rejects junk', () => {
  assert.strictEqual(gorgias.normalizeSubdomain('yourstore'), 'yourstore');
  assert.strictEqual(gorgias.normalizeSubdomain('https://YourStore.gorgias.com/app'), 'yourstore');
  assert.strictEqual(gorgias.normalizeSubdomain('evil.com/x'), '');
  assert.strictEqual(gorgias.normalizeSubdomain('-bad-'), '');
  assert.strictEqual(gorgias.normalizeSubdomain(''), '');
});

test('finds newest customer image, skips notes, agents, and non-images', () => {
  const found = gorgias.findImageAttachment([
    { channel: 'email', from_agent: false, created_datetime: '2026-12-30T10:00:00Z',
      attachments: [{ id: 1, url: 'https://x/old.jpg', content_type: 'image/jpeg' }] },
    { channel: 'internal-note', public: false, from_agent: true,
      created_datetime: '2026-12-30T12:00:00Z',
      attachments: [{ id: 2, url: 'https://x/note.jpg', content_type: 'image/jpeg' }] },
    { channel: 'email', from_agent: false, created_datetime: '2026-12-30T11:00:00Z',
      attachments: [
        { id: 3, url: 'https://x/receipt.pdf', content_type: 'application/pdf' },
        { id: 4, url: 'https://x/new.png', content_type: 'image/png', name: 'new.png' },
      ] },
  ]);
  assert.strictEqual(found.attachment.id, 4);
  assert.strictEqual(gorgias.findImageAttachment([
    { channel: 'email', from_agent: false, attachments: [] },
  ]), null);
});

test('damage filter matches damage and refund words only', () => {
  const positives = [
    'Tub arrived damaged', 'It came broken', 'The seal is cracked',
    'Powder is leaking everywhere', 'It spilled in the box',
    'This is defective', 'I want a refund', 'Send a replacement please',
    'The lid is torn', 'It stopped working', 'Mold inside the tub',
  ];
  for (const text of positives) {
    assert.ok(gorgias.damageClaimMatch(text), 'should match: ' + text);
  }
  const negatives = [
    'Where is my order?', 'Love this product, selfie attached',
    'How do I use this?', 'Thanks, it arrived today',
    'Cracker recipe in the photo', 'Breakfast photo attached',
    'The fruit is ripe', 'Can I get a return label?',
    '', null, undefined,
  ];
  for (const text of negatives) {
    assert.strictEqual(gorgias.damageClaimMatch(text), null,
      'should not match: ' + text);
  }
});

test('customer message text excludes agents, notes, and HTML tags', () => {
  const text = gorgias.customerMessageText([
    { channel: 'email', from_agent: false, subject: 'Hi',
      body_html: '<p>It arrived <b>damaged</b> &amp; leaking</p>' },
    { channel: 'email', from_agent: true,
      body_text: 'Sorry it was broken, refund sent' },
    { channel: 'internal-note', public: false, from_agent: true,
      body_text: 'Nautilus: Likely AI-edited, damaged claim' },
    { channel: 'chat', from_agent: false, body_text: 'Photo attached' },
  ]);
  assert.match(text, /arrived damaged & leaking/);
  assert.match(text, /Photo attached/);
  assert.ok(!/refund sent|AI-edited/.test(text), text);
});

test('dashboard explains the damage-only filter, no em dashes', () => {
  const dashboard = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  assert.match(dashboard, /Damage claims only/);
  assert.match(dashboard, /damaged, broken, cracked, leaking, spilled, defective, refund, or replacement/);
  assert.match(dashboard, /do not count toward your limit/);
  for (const file of ['public/dashboard.html', 'lib/gorgias.js', 'server.js']) {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.ok(!text.includes('—'), file + ' contains an em dash');
  }
});

test('credentials only sent to Gorgias attachment hosts', async () => {
  const seen = [];
  const fetchImpl = async () => ({
    status: 200,
    text: async () => JSON.stringify({ data: [{
      channel: 'email', from_agent: false,
      attachments: [{ id: 9, url: seen.url, content_type: 'image/jpeg' }],
    }] }),
  });
  const creds = { subdomain: 'yourstore', email: 'a@b.com', apiKey: 'sekret-key-1234' };
  const fetchImage = async (url, opts) => { seen.push(opts.headers); return { imageBase64: 'x', mimeType: 'image/jpeg' }; };

  seen.url = 'https://cdn.example.com/photo.jpg';
  await gorgias.pullTicketImage(creds, 42, { fetchImpl, fetchImage });
  assert.strictEqual(seen[0], undefined);

  seen.url = 'https://yourstore.gorgias.com/attachments/photo.jpg';
  await gorgias.pullTicketImage(creds, 42, { fetchImpl, fetchImage });
  assert.match(seen[1].Authorization, /^Basic /);
  assert.ok(!seen[1].Authorization.includes('sekret'));
});

// ---------- end to end with mock Gorgias + mock OpenAI ----------
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1',
    () => resolve(server.address().port)));
}
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('gorgias POST answers 202 fast, scans in background, dedupes', async (t) => {
  const jpeg = fs.readFileSync(path.join(__dirname, '..', 'hero-options', 'A-dark-courier.jpg'));
  const gorgiasCalls = [];
  let mockPort;
  const mockGorgias = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const body = req.method === 'POST' ? await readJson(req) : null;
    gorgiasCalls.push({ method: req.method, path: url.pathname, body,
      auth: req.headers.authorization });
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/photo.jpg') {
      // Attachment downloads often come back as octet-stream.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(jpeg);
    }
    if (req.method === 'GET' && url.pathname === '/api/tickets') return json(200, { data: [] });
    if (req.method === 'GET' && url.pathname === '/api/messages' && url.searchParams.get('ticket_id') === '777') {
      return json(200, { data: [{
        id: 1, channel: 'email', from_agent: false,
        created_datetime: '2026-12-30T12:00:00Z',
        attachments: [{ id: 55, name: 'damage.jpg', content_type: 'image/jpeg',
          size: jpeg.length, url: 'http://127.0.0.1:' + mockPort + '/photo.jpg' }],
      }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/messages' && url.searchParams.get('ticket_id') === '555') {
      return json(200, { data: [{
        id: 3, channel: 'email', from_agent: false,
        body_text: 'It arrived damaged, photo attached',
        created_datetime: '2026-12-30T12:00:00Z',
        attachments: [{ id: 56, name: 'damage.jpg', content_type: 'image/jpeg',
          size: jpeg.length, url: 'http://127.0.0.1:' + mockPort + '/photo.jpg' }],
      }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/messages' && url.searchParams.get('ticket_id') === '666') {
      return json(200, { data: [{
        id: 4, channel: 'email', from_agent: false,
        body_text: 'Love it! Selfie with my order attached',
        created_datetime: '2026-12-30T12:00:00Z',
        attachments: [{ id: 57, name: 'selfie.jpg', content_type: 'image/jpeg',
          size: jpeg.length, url: 'http://127.0.0.1:' + mockPort + '/photo.jpg' }],
      }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/messages' && url.searchParams.get('ticket_id') === '444') {
      return json(200, { data: [{
        id: 5, channel: 'email', from_agent: false,
        body_text: 'Photo attached, see for yourself',
        created_datetime: '2026-12-30T12:00:00Z',
        attachments: [{ id: 58, name: 'photo.jpg', content_type: 'image/jpeg',
          size: jpeg.length, url: 'http://127.0.0.1:' + mockPort + '/photo.jpg' }],
      }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/tickets/444') {
      return json(200, { id: 444, subject: 'Refund please, tub leaking' });
    }
    if (req.method === 'GET' && url.pathname === '/api/tickets/666') {
      return json(200, { id: 666, subject: 'Great product' });
    }
    if (req.method === 'GET' && url.pathname === '/api/messages' && url.searchParams.get('ticket_id') === '888') {
      return json(200, { data: [{ id: 2, channel: 'email', from_agent: false, attachments: [] }] });
    }
    if (req.method === 'POST' && /\/messages$/.test(url.pathname)) return json(201, { id: 99 });
    if (req.method === 'POST' && /\/tags$/.test(url.pathname)) {
      res.writeHead(201); return res.end();
    }
    return json(404, {});
  });
  mockPort = await listen(mockGorgias);

  let chatCalls = 0;
  const mockOpenAi = http.createServer(async (req, res) => {
    const requestBody = await readJson(req).catch(() => ({}));
    if (!req.url.includes('content_provenance_checks')) {
      chatCalls += 1;
      if (JSON.stringify(requestBody).includes('FORCE_FAIL')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'mock failure' } }));
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    // The real checker takes seconds. That is the whole point of the
    // async Gorgias endpoint: Gorgias only waits about 5 seconds.
    await new Promise((r) => setTimeout(r, 1000));
    const verdict = {
      verdict: 'likely_ai_edited', riskScore: 85,
      summary: 'The damage looks edited in.',
      textFindings: [
        { text: 'GHOST', location: 'on the box', orientation: 'normal',
          note: 'Brand name on packaging.' },
        { text: 'OVE FOR AY', location: 'on the shaker', orientation: 'garbled',
          note: 'Letters are nonsense.' },
      ],
      claimRegion: '',
      evidenceSignals: [
        'OpenAI provenance signal detected in this file (C2PA/SynthID), meaning OpenAI tools processed it.',
        'Spilled powder coats surfaces unnaturally.',
        'Container geometry looks distorted.',
        'No visible shadows consistent with real spills.',
        'on the box: Brand name on packaging.',
        'on the box: Product description on packaging.',
      ],
      areasToZoom: [], recommendedNextStep: 'Ask for another photo.',
      customerReply: 'Could you send one more photo?',
    };
    // Text-audit pass gets findings only, so a pass-1 failure cannot be
    // rescued by the mock verdict's garbled finding.
    const isAudit = JSON.stringify(requestBody).includes('text-audit pass');
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-gorgias-test-'));
  const appPort = 19000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: 'test-openai-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      OPENAI_PROVENANCE_ENABLED: '1', // backup under test; local reader on by default
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      GORGIAS_NOTE_DELAY_MS: '800',
      GORGIAS_API_BASE_URL: 'http://127.0.0.1:' + mockPort,
      // The test owner is the site admin, but dashboard integrations
      // still follow the account plan, so the test upgrades it below.
      ADMIN_EMAILS: 'owner@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockGorgias.close(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  const signup = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.com', password: 'password123',
      name: 'Owner', company: 'Store' }),
  });
  assert.strictEqual(signup.status, 201);
  const signupData = await signup.json();
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  await enableAuthenticator(fetchCall(base), cookie, 'owner@example.com');
  const authed = (method, apiPath, body) => fetch(base + apiPath, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const upgrade = await authed('POST',
    '/api/admin/users/' + signupData.user.id + '/plan', { plan: 'starter' });
  assert.strictEqual(upgrade.status, 200, 'test account is on a paid plan');

  // Save connection: response masked, plain key nowhere in the store file.
  const save = await authed('POST', '/api/integrations/gorgias', {
    subdomain: 'yourstore.gorgias.com', email: 'agent@example.com',
    apiKey: 'gorgias-secret-key-9876',
  });
  const saved = await save.json();
  assert.strictEqual(save.status, 200);
  assert.deepStrictEqual(
    { connected: saved.gorgias.connected, subdomain: saved.gorgias.subdomain,
      last4: saved.gorgias.apiKeyLast4 },
    { connected: true, subdomain: 'yourstore', last4: '9876' });
  assert.ok(!JSON.stringify(saved).includes('gorgias-secret'));
  const storeText = fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');
  assert.ok(!storeText.includes('gorgias-secret-key-9876'));

  const testRes = await authed('POST', '/api/integrations/gorgias/test', {});
  assert.strictEqual(testRes.status, 200);

  const keyRes = await authed('POST', '/api/keys', { name: 'Gorgias' });
  const { key } = await keyRes.json();
  const gorgiasCheck = (body) => fetch(base + '/api/v1/gorgias/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  });

  const waitFor = async (fn, label) => {
    for (let i = 0; i < 60; i++) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.fail('timed out waiting for ' + label);
  };
  const noteCount = () => gorgiasCalls
    .filter((c) => c.method === 'POST' && c.path.endsWith('/messages')).length;
  const usageUsed = async () =>
    (await (await authed('GET', '/api/auth/me')).json()).usage.used;

  // Bad auth still fails fast and synchronously.
  const noAuth = await fetch(base + '/api/v1/gorgias/check', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket_id: '777' }),
  });
  assert.strictEqual(noAuth.status, 401);

  // The exact body Cameron's HTTP integration sends, fired twice at
  // once (retry / double trigger). Both answer 202 with an EMPTY body
  // (a populated response appears to break the Gorgias AI Agent) well
  // before the slow checker finishes; only one check runs.
  const started = Date.now();
  const [first, twin] = await Promise.all([
    gorgiasCheck({ ticket_id: '777', claim: 'Tub arrived damaged' }),
    gorgiasCheck({ ticket_id: '777', claim: 'Tub arrived damaged' }),
  ]);
  const elapsed = Date.now() - started;
  for (const res of [first, twin]) {
    assert.strictEqual(res.status, 202);
    assert.deepStrictEqual(await res.json(), {});
  }
  assert.ok(elapsed < 900, '202 took ' + elapsed + 'ms, scanner needs 1000ms+');
  assert.strictEqual(noteCount(), 0, 'note posted before scanner finished');

  // Check is recorded, then the note waits out GORGIAS_NOTE_DELAY_MS.
  for (let i = 0; i < 60 && (await usageUsed()) < 1; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.strictEqual(await usageUsed(), 1);
  assert.strictEqual(noteCount(), 0, 'note posted before the delay elapsed');
  await waitFor(() => noteCount() === 1, 'verdict note');
  await new Promise((r) => setTimeout(r, 500)); // twin job settles
  assert.strictEqual(noteCount(), 1, 'duplicate trigger posted a second note');
  assert.strictEqual(await usageUsed(), 1, 'duplicate trigger double-counted usage');

  const note = gorgiasCalls.find((c) => c.method === 'POST' && c.path.endsWith('/messages'));
  assert.strictEqual(note.body.channel, 'internal-note');
  assert.strictEqual(note.body.public, false);
  assert.strictEqual(note.body.from_agent, true);
  assert.match(note.body.body_text, /^Nautilus: Likely AI-edited · risk 85\/100\n\nWhy:\n/);
  assert.ok(!/synthid|openai|chatgpt|c2pa|content credentials/i
    .test(note.body.body_text),
    'Gorgias note hides marker source: ' + note.body.body_text);
  assert.match(note.body.body_text, /Garbled text on the shaker: "OVE FOR AY"\./);
  assert.ok(!/Brand name on packaging|Product description on packaging/.test(note.body.body_text),
    'weak/normal text findings leaked into note: ' + note.body.body_text);
  assert.strictEqual((note.body.body_text.match(/^• /gm) || []).length, 3,
    'note should carry 3 evidence bullets max: ' + note.body.body_text);
  assert.match(note.body.body_text, /\n\nNext: Ask for another photo\.\n\nReply draft:\nCould you send one more photo\?\n\nDecision support only, not proof\.$/);
  const tag = gorgiasCalls.find((c) => c.method === 'POST' && c.path.endsWith('/tags'));
  assert.deepStrictEqual(tag.body, { names: ['nautilus-likely-ai-edited'] });
  assert.match(gorgiasCalls[0].auth, /^Basic /);

  // Same ticket again (the verdict note retriggering the integration):
  // 202, then deduped in the background. No usage, no 2nd note.
  const again = await gorgiasCheck({ ticket_id: '777', claim: 'Tub arrived damaged' });
  assert.strictEqual(again.status, 202);
  await new Promise((r) => setTimeout(r, 800));
  assert.strictEqual(noteCount(), 1);
  assert.strictEqual(await usageUsed(), 1);

  // Ticket with no photo: 202, skipped quietly in the background.
  const noPhoto = await gorgiasCheck({ ticket_id: '888', claim: 'Where is my order' });
  assert.strictEqual(noPhoto.status, 202);
  await new Promise((r) => setTimeout(r, 800));
  assert.strictEqual(noteCount(), 1);
  assert.strictEqual(await usageUsed(), 1);

  // Direct image to the Gorgias endpoint (image_url shape, base64 here
  // because the mock photo host is localhost): deduped by photo
  // identity while running and after completion.
  const directBody = { ticket_id: '999', claim: 'Damaged',
    imageBase64: jpeg.toString('base64'), mimeType: 'image/jpeg' };
  const directFirst = await gorgiasCheck(directBody);
  assert.strictEqual(directFirst.status, 202);
  const directTwin = await gorgiasCheck(directBody);
  assert.strictEqual(directTwin.status, 202);
  assert.deepStrictEqual(await directTwin.json(), {});
  await waitFor(() => noteCount() === 2, 'direct-image verdict note');
  const directAgain = await gorgiasCheck(directBody);
  assert.strictEqual(directAgain.status, 202);
  assert.deepStrictEqual(await directAgain.json(), {});
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(noteCount(), 2);
  assert.strictEqual(await usageUsed(), 2);

  // Direct API stays synchronous: verdict in the response.
  const direct = await fetch(base + '/api/v1/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ imageBase64: jpeg.toString('base64'),
      mimeType: 'image/jpeg', claim: 'Damaged' }),
  });
  assert.strictEqual(direct.status, 200);
  const directResult = await direct.json();
  assert.strictEqual(directResult.verdict, 'likely_ai_edited');
  assert.strictEqual(directResult.usage.used, 3);

  // Damage-only filter: a selfie ticket with a photo is skipped in
  // pull mode. No note, no usage, no checker call, no photo download.
  const callsBeforeSkip = chatCalls;
  const downloadsBeforeSkip = gorgiasCalls
    .filter((c) => c.path === '/photo.jpg').length;
  const selfie = await gorgiasCheck({ ticket_id: '666', claim: 'Great product' });
  assert.strictEqual(selfie.status, 202);
  assert.deepStrictEqual(await selfie.json(), {});
  await new Promise((r) => setTimeout(r, 800));
  assert.strictEqual(noteCount(), 2, 'non-damage ticket posted a note');
  assert.strictEqual(await usageUsed(), 3, 'non-damage ticket counted usage');
  assert.strictEqual(chatCalls, callsBeforeSkip, 'non-damage ticket ran the scanner');
  assert.strictEqual(
    gorgiasCalls.filter((c) => c.path === '/photo.jpg').length,
    downloadsBeforeSkip, 'non-damage ticket downloaded the photo');

  // The skipped photo was not claimed: when the customer adds damage
  // words, a retrigger checks that same photo.
  const nowDamage = await gorgiasCheck(
    { ticket_id: '666', claim: 'Actually it arrived damaged' });
  assert.strictEqual(nowDamage.status, 202);
  await waitFor(() => noteCount() === 3, 'damage retrigger note');
  assert.strictEqual(await usageUsed(), 4);

  // Subject-only claim: the body claim and customer message have no
  // damage word, but the ticket subject does, so it still checks.
  const subjectOnly = await gorgiasCheck({ ticket_id: '444', claim: 'Question' });
  assert.strictEqual(subjectOnly.status, 202);
  await waitFor(() => noteCount() === 4, 'subject-only damage note');
  assert.strictEqual(await usageUsed(), 5);

  // Checker failure: no note (a failure note would retrigger and
  // loop), no usage, and an immediate retry is held off by the
  // failure tombstone instead of re-running the checker.
  const failing = await gorgiasCheck({ ticket_id: '555', claim: 'FORCE_FAIL' });
  assert.strictEqual(failing.status, 202);
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual(noteCount(), 4);
  assert.strictEqual(await usageUsed(), 5);
  const callsAfterFailure = chatCalls;
  const failingRetry = await gorgiasCheck({ ticket_id: '555', claim: 'FORCE_FAIL' });
  assert.strictEqual(failingRetry.status, 202);
  await new Promise((r) => setTimeout(r, 800));
  assert.strictEqual(chatCalls, callsAfterFailure, 'retry re-ran the scanner');
  assert.strictEqual(noteCount(), 4);

  // Disconnect clears it; ticket-only check then explains how to connect.
  await authed('DELETE', '/api/integrations/gorgias', {});
  const disconnected = await gorgiasCheck({ ticket_id: '777', claim: 'x' });
  assert.strictEqual(disconnected.status, 400);
  assert.strictEqual((await disconnected.json()).code, 'gorgias_not_connected');
});
