// Free plan gate tests. Run: node --test tests/free-plan.test.js
// Free = 20 dashboard checks, no API keys / Gorgias / direct API.
// Paid plans keep integration access. The site admin's own account
// follows its plan like a regular customer account.
// Everything is mocked locally: no live OpenAI or Gorgias calls.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('landing shows a Free card in a responsive 4-card grid', () => {
  const html = read('public/index.html');
  const grid = html.slice(html.indexOf('<div class="price-grid"'),
    html.indexOf('<p id="pricing-note">'));
  assert.strictEqual((grid.match(/class="price[ "]/g) || []).length, 4, 'four cards');
  for (const line of [
    '<div class="tier">Free</div>',
    '$0<span> / month</span>',
    '20 scans included',
    'Dashboard photo scans',
    'No integrations or API',
    'id="free-plan-btn" href="/signup">Start free</a>',
    '>1,000</span> scans included',
    '>5,000</span> scans included',
  ]) assert.ok(grid.includes(line), line);
  assert.ok(grid.indexOf('>Free</div>') < grid.indexOf('>Starter</div>'),
    'Free card first');
  assert.ok(html.includes('.price-grid{display:grid;grid-template-columns:repeat(4,1fr)'));
  assert.ok(html.includes('@media(max-width:1100px) and (min-width:901px){.price-grid{grid-template-columns:repeat(2,1fr)}}'));
  assert.ok(html.includes('.price-grid{display:flex;overflow-x:auto;scroll-snap-type:x mandatory'));
  assert.ok(html.includes('.price{flex:0 0 84vw;scroll-snap-align:center}'));
  assert.ok(!html.includes('\u2014'), 'no em dash');
});

test('dashboard hides integrations for free users', () => {
  const html = read('public/dashboard.html');
  // Hidden until the plan loads, and stays hidden on Free: the
  // Settings row, the section itself, and the Account shortcut.
  for (const id of ['settings-integrations-row',
    'integrations-section']) {
    assert.ok(html.includes('id="' + id + '" style="display:none"'), id);
  }
  assert.ok(html.includes('id="side-integrations"'));
  assert.ok(html.includes('var integrationsHidden = true;'));
  assert.ok(html.includes('if (name === "integrations" && integrationsHidden)'),
    'direct #integrations link lands on overview');
  assert.ok(html.includes('u.plan === "free"'));
  assert.ok(html.includes('applyIntegrationLock(u)'));
  assert.ok(html.includes('u.integrationsAccess'));
  // Paid access loads keys/Gorgias only after access is confirmed,
  // so Free never calls those endpoints from the dashboard.
  assert.ok(html.includes('integrationsLoaded'));
  assert.ok(!html.includes('\n  loadKeys();'), 'no top-level key load');
  assert.ok(!html.includes('\n  loadGorgias();'), 'no top-level Gorgias load');
  // Member seats on paid plans still get the locked explanation.
  assert.ok(html.includes('id="integrations-locked"'));
  assert.ok(html.includes('Integrations are managed by owners and admins.'));
  assert.ok(!html.includes('id="acc-support"'),
    'no duplicate support block on Account');
  assert.ok(html.includes('support@nautiluscx.com'),
    'Free gets email support in plan details');
  assert.ok(html.includes('"upgrade_required"'), 'handles server 403');
  assert.ok(!html.includes('\u2014'), 'no em dash');
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1',
    () => resolve(server.address().port)));
}
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('server enforces the gate for free and admin accounts, paid access works', async (t) => {
  const jpeg = fs.readFileSync(path.join(root, 'hero-options', 'A-dark-courier.jpg'));
  const imageBase64 = jpeg.toString('base64');

  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    const verdict = {
      verdict: 'likely_real', riskScore: 10, summary: 'Looks real.',
      textFindings: [], claimRegion: '', evidenceSignals: [],
      areasToZoom: [], recommendedNextStep: 'Refund as normal.',
      customerReply: '',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-free-test-'));
  const appPort = 21000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      ADMIN_EMAILS: 'admin@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  const call = async (method, apiPath, { cookie, body, headers } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(headers || {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Test', company: 'Store' },
    });
    assert.strictEqual(r.status, 201, email);
    await enableAuthenticator(call, r.cookie, email);
    return r;
  };
  const expectUpgrade = (r, label) => {
    assert.strictEqual(r.status, 403, label);
    assert.strictEqual(r.data.code, 'upgrade_required', label);
    assert.match(r.data.error, /paid plans/, label);
  };

  // --- Free user: integrations locked, dashboard scan allowed ---
  const free = await signup('free@example.com');
  assert.strictEqual(free.data.user.plan, 'free');
  assert.strictEqual(free.data.user.integrationsAccess, false);
  const fc = free.cookie;
  expectUpgrade(await call('GET', '/api/keys', { cookie: fc }), 'list keys');
  expectUpgrade(await call('POST', '/api/keys', { cookie: fc, body: { name: 'x' } }), 'create key');
  expectUpgrade(await call('GET', '/api/integrations/gorgias', { cookie: fc }), 'get gorgias');
  expectUpgrade(await call('POST', '/api/integrations/gorgias', {
    cookie: fc,
    body: { subdomain: 'yourstore', email: 'a@b.com', apiKey: 'gorgias-key-1234' },
  }), 'save gorgias');
  expectUpgrade(await call('POST', '/api/integrations/gorgias/test',
    { cookie: fc, body: {} }), 'test gorgias');
  // Cleanup stays allowed so a downgraded user can disconnect.
  assert.strictEqual((await call('DELETE', '/api/integrations/gorgias',
    { cookie: fc, body: {} })).status, 200);
  const dash = await call('POST', '/api/analyze', {
    cookie: fc, body: { imageBase64, mimeType: 'image/jpeg', claimContext: 'damaged' },
  });
  assert.strictEqual(dash.status, 200, 'free dashboard check works');
  assert.strictEqual(dash.data.usage.plan, 'free');
  assert.strictEqual(dash.data.usage.limit, 20);

  // --- Site admin on Free: regular customer limits in the dashboard ---
  const admin = await signup('admin@example.com');
  assert.strictEqual(admin.data.user.plan, 'free');
  assert.strictEqual(admin.data.user.isAdmin, true);
  assert.strictEqual(admin.data.user.integrationsAccess, false);
  assert.strictEqual(admin.data.user.team.seatLimit, 1);
  const ac = admin.cookie;
  expectUpgrade(await call('GET', '/api/keys', { cookie: ac }),
    'admin free list keys');
  expectUpgrade(await call('POST', '/api/keys', {
    cookie: ac, body: { name: 'Gorgias' },
  }), 'admin free create key');
  expectUpgrade(await call('GET', '/api/integrations/gorgias', { cookie: ac }),
    'admin free get gorgias');
  expectUpgrade(await call('POST', '/api/integrations/gorgias', {
    cookie: ac,
    body: { subdomain: 'yourstore', email: 'a@b.com', apiKey: 'gorgias-key-1234' },
  }), 'admin free save gorgias');
  const adminTeam = await call('GET', '/api/team', { cookie: ac });
  assert.strictEqual(adminTeam.status, 200);
  assert.strictEqual(adminTeam.data.seatLimit, 1);
  assert.strictEqual(adminTeam.data.canInvite, false);
  const adminInvite = await call('POST', '/api/team/invites', {
    cookie: ac, body: { email: 'teammate@example.com', role: 'member' },
  });
  assert.strictEqual(adminInvite.status, 403);
  assert.strictEqual(adminInvite.data.code, 'upgrade_required');

  // --- Paid user: access, then downgrade locks the live key ---
  const created = await call('POST', '/api/admin/users', {
    cookie: ac,
    body: { email: 'paid@example.com', name: 'Paid', company: 'Store',
      plan: 'starter', password: 'password123' },
  });
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.data.user.integrationsAccess, true);
  const paidId = created.data.user.id;
  const login = await call('POST', '/api/auth/login', {
    body: { email: 'paid@example.com', password: 'password123' },
  });
  assert.strictEqual(login.status, 200);
  assert.strictEqual(login.data.twoFactorSetupRequired, true,
    'admin-created customer lands on two-factor setup first');
  await enableAuthenticator(call, login.cookie, 'paid@example.com');
  const pc = login.cookie;
  const paidKey = await call('POST', '/api/keys', { cookie: pc, body: { name: 'API' } });
  assert.strictEqual(paidKey.status, 201, 'paid can create keys');
  const bearer = { Authorization: 'Bearer ' + paidKey.data.key };
  const apiCheck = await call('POST', '/api/v1/check', {
    headers: bearer, body: { imageBase64, mimeType: 'image/jpeg', claim: 'damaged' },
  });
  assert.strictEqual(apiCheck.status, 200, 'paid direct API works');

  const downgrade = await call('POST', '/api/admin/users/' + paidId + '/plan',
    { cookie: ac, body: { plan: 'free' } });
  assert.strictEqual(downgrade.status, 200);
  assert.strictEqual(downgrade.data.user.integrationsAccess, false);
  expectUpgrade(await call('POST', '/api/v1/check', {
    headers: bearer, body: { imageBase64, mimeType: 'image/jpeg', claim: 'damaged' },
  }), 'downgraded direct API');
  expectUpgrade(await call('POST', '/api/v1/gorgias/check', {
    headers: bearer, body: { ticket_id: '123', claim: 'damaged' },
  }), 'downgraded gorgias API');
  // Revoking the now-locked key stays allowed for cleanup.
  const revoke = await call('POST',
    '/api/keys/' + paidKey.data.apiKey.id + '/revoke', { cookie: pc, body: {} });
  assert.strictEqual(revoke.status, 200, 'free user can revoke own key');
});
