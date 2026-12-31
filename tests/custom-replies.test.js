// Custom reply drafts: paid plans only. Voice, policy, and sign-off
// shape customerReply; Free and demo keep the standard draft, and a
// downgraded account's saved settings stop applying.
// Run: node --test tests/custom-replies.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('plans and dashboard list custom replies as paid only', () => {
  const plans = read('public/plans.html');
  assert.ok(plans.includes('Custom reply drafts<small>Your voice, policy, and sign-off</small>'));
  assert.strictEqual((plans.match(/<span>Custom reply drafts<\/span>/g) || []).length, 4,
    'mobile cards list it for every plan');
  assert.ok(plans.includes('team seats, helpdesk integration, API, and custom reply drafts'));
  const index = read('public/index.html');
  assert.ok(index.includes('No custom reply drafts'), 'Free card excludes it');
  assert.ok(index.includes('Custom reply drafts in your voice'), 'Starter card includes it');
  const dash = read('public/dashboard.html');
  for (const line of [
    'id="reply-settings-card"', 'id="reply-voice"', 'id="reply-policy"',
    'id="reply-signoff"', 'Custom reply drafts are on paid plans.',
    'fetch("/api/account/reply-settings"', 'applyReplySettings(u)',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  for (const file of ['public/plans.html', 'public/index.html',
    'public/dashboard.html', 'server.js', 'lib/store.js']) {
    assert.ok(!read(file).includes('—'), file + ': no em dash');
  }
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

test('paid settings save and shape replies, free is locked out', async (t) => {
  const prompts = [];
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    const text = JSON.stringify(body);
    const isAudit = text.includes('text-audit pass');
    if (!isAudit) prompts.push(text);
    const verdict = {
      verdict: 'likely_ai_edited', riskScore: 85, summary: 'Edited.',
      textFindings: [], claimRegion: '', evidenceSignals: ['Garbled text.'],
      areasToZoom: [], recommendedNextStep: 'Ask for another photo.',
      customerReply: 'Hey, could you send your order number and one more photo?',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-replies-'));
  const passwordHash = await auth.hashPassword('password123');
  const now = new Date().toISOString();
  const mkUser = (id, email, extra = {}) => ({
    id, email, password_hash: passwordHash, name: 'Test', company: 'Acme',
    plan: 'free', checks_limit: 20, is_suspended: false,
    email_verified_at: now, created_at: now, ...extra,
  });
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    unlocks: [], waitlist: [], sessions: [], checks: [],
    checkFeedback: [], userCheckFeedback: [], apiKeys: [],
    gorgiasConnections: [], emailLogs: [], totpChallenges: [],
    demoCapHits: [], settings: {},
    users: [
      // Saved settings on a Free row must not apply or show.
      mkUser('free-1', 'free@acme.com', {
        reply_voice: 'Free voice', reply_signoff: 'Free sign-off',
      }),
      mkUser('paid-1', 'paid@acme.com', { plan: 'starter', checks_limit: 1000 }),
      mkUser('member-1', 'member@acme.com', {
        team_owner_id: 'paid-1', team_role: 'member',
      }),
    ],
  }));

  const appPort = 23000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(appPort),
      DATA_DIR: dataDir, DATABASE_URL: '', ALLOW_EPHEMERAL_STORE: '1',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: { 'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const login = async (email) => {
    const res = await call('POST', '/api/auth/login',
      { body: { email, password: 'password123' } });
    assert.strictEqual(res.status, 200, email + ' login');
    if (res.data.twoFactorRequired) {
      return (await completeLogin(call, res, email)).cookie;
    }
    if (res.data.twoFactorSetupRequired) {
      await enableAuthenticator(call, res.cookie, email);
    }
    return res.cookie;
  };
  const freeCookie = await login('free@acme.com');
  const paidCookie = await login('paid@acme.com');
  const memberCookie = await login('member@acme.com');

  // Free: locked, settings hidden.
  let res = await call('GET', '/api/auth/me', { cookie: freeCookie });
  assert.strictEqual(res.data.user.customRepliesAccess, false);
  assert.deepStrictEqual(res.data.user.replySettings,
    { voice: '', policy: '', signOff: '' });
  res = await call('POST', '/api/account/reply-settings', {
    cookie: freeCookie, body: { voice: 'Warm' },
  });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(res.data.code, 'upgrade_required');

  // Paid owner saves; member can see but not edit.
  res = await call('POST', '/api/account/reply-settings', {
    cookie: paidCookie,
    body: {
      voice: 'Warm and short. No exclamation points.',
      policy: 'Always ask for the order number. Replacement before refund.',
      signOff: 'Thanks,\nMaya - Acme Support',
    },
  });
  assert.strictEqual(res.status, 200, JSON.stringify(res.data));
  assert.strictEqual(res.data.replySettings.signOff, 'Thanks,\nMaya - Acme Support');
  res = await call('GET', '/api/auth/me', { cookie: memberCookie });
  assert.strictEqual(res.data.user.customRepliesAccess, true);
  assert.strictEqual(res.data.user.canEditReplySettings, false);
  assert.strictEqual(res.data.user.replySettings.voice,
    'Warm and short. No exclamation points.');
  res = await call('POST', '/api/account/reply-settings', {
    cookie: memberCookie, body: { voice: 'Nope' },
  });
  assert.strictEqual(res.status, 403);
  res = await call('POST', '/api/account/reply-settings', {
    cookie: paidCookie, body: { voice: 'x'.repeat(301) },
  });
  assert.strictEqual(res.status, 400, 'voice cap enforced');

  const imageBase64 = fs.readFileSync(
    path.join(root, 'hero-options', 'A-dark-courier.jpg')).toString('base64');
  const analyze = (cookie) => call('POST', '/api/analyze', {
    cookie,
    body: { imageBase64, mimeType: 'image/jpeg', claimContext: 'Torn hoodie' },
  });

  // Paid check: prompt carries the settings and guardrails, and the
  // sign-off is appended even though the model left it out.
  res = await analyze(paidCookie);
  assert.strictEqual(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  assert.ok(res.data.result.customerReply.endsWith('Thanks,\nMaya - Acme Support'),
    res.data.result.customerReply);
  const paidPrompt = prompts[prompts.length - 1];
  for (const line of ['CUSTOM REPLY SETTINGS', 'Warm and short',
    'Always ask for the order number', 'Maya - Acme Support',
    'must not change the verdict', 'Never accuse']) {
    assert.ok(paidPrompt.includes(line), 'prompt: ' + line);
  }

  // Free check: no custom settings reach the prompt or the reply.
  res = await analyze(freeCookie);
  assert.strictEqual(res.status, 200, JSON.stringify(res.data).slice(0, 300));
  assert.ok(!res.data.result.customerReply.includes('sign-off'));
  assert.ok(!prompts[prompts.length - 1].includes('CUSTOM REPLY SETTINGS'));
  assert.ok(!prompts[prompts.length - 1].includes('Free voice'));
});
