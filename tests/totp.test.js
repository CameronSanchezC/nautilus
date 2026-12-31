// Optional TOTP two-factor tests: RFC vectors, QR structure, and the
// full flow end to end (setup, enable, login challenge, recovery code,
// replay rejection, disable, admin reset).
// Run: node --test tests/totp.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const totp = require('../lib/totp');
const { encodeQr, qrSvg } = require('../lib/qr');

test('totp: RFC 6238 vectors, base32, drift window, replay block', () => {
  // RFC 6238 SHA-1 test secret is the ASCII string below.
  const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
  assert.strictEqual(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.strictEqual(totp.totp(secret, 59000), '287082');
  assert.strictEqual(totp.totp(secret, 1111111109000), '081804');
  assert.strictEqual(totp.totp(secret, 1234567890000), '005924');
  assert.deepStrictEqual(
    totp.base32Decode(secret), Buffer.from('12345678901234567890'));

  const now = 1700000000000;
  const counter = totp.counterFor(now);
  const code = totp.hotp(secret, counter);
  assert.strictEqual(totp.verifyTotp(secret, code, { timeMs: now }), counter);
  // One step of drift either side is accepted.
  assert.strictEqual(
    totp.verifyTotp(secret, totp.hotp(secret, counter - 1), { timeMs: now }),
    counter - 1);
  assert.strictEqual(
    totp.verifyTotp(secret, totp.hotp(secret, counter + 1), { timeMs: now }),
    counter + 1);
  // Two steps away, wrong shape, and replay are rejected.
  assert.strictEqual(
    totp.verifyTotp(secret, totp.hotp(secret, counter + 2), { timeMs: now }),
    null);
  assert.strictEqual(totp.verifyTotp(secret, '12345', { timeMs: now }), null);
  assert.strictEqual(totp.verifyTotp(secret, 'abcdef', { timeMs: now }), null);
  assert.strictEqual(
    totp.verifyTotp(secret, code, { timeMs: now, lastCounter: counter }),
    null, 'same code cannot be replayed');

  const generated = totp.generateSecret();
  assert.strictEqual(generated.length, 32);
  const url = totp.otpauthUrl(generated, 'cameron@ghostlifestyle.com');
  assert.match(url, /^otpauth:\/\/totp\/Nautilus%3Acameron%40ghostlifestyle\.com\?secret=/);
  assert.match(url, /issuer=Nautilus/);

  const codes = totp.generateRecoveryCodes();
  assert.strictEqual(codes.length, 10);
  assert.strictEqual(new Set(codes).size, 10);
  for (const code2 of codes) {
    assert.match(code2, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    assert.strictEqual(totp.looksLikeRecoveryCode(code2), true);
    assert.strictEqual(
      totp.hashRecoveryCode(code2.toLowerCase().replace(/-/g, ' ')),
      totp.hashRecoveryCode(code2), 'hash ignores case and separators');
  }
  assert.strictEqual(totp.looksLikeRecoveryCode('123456'), false);
});

test('qr: matrix structure and SVG for an otpauth URI', () => {
  const uri = totp.otpauthUrl(totp.generateSecret(), 'cameron@ghostlifestyle.com');
  const qr = encodeQr(uri);
  assert.strictEqual(qr.size, qr.version * 4 + 17);
  // Finder pattern corners: dark border, light ring, dark core.
  assert.strictEqual(qr.modules[0][0], true);
  assert.strictEqual(qr.modules[1][1], false);
  assert.strictEqual(qr.modules[3][3], true);
  assert.strictEqual(qr.modules[0][qr.size - 1], true);
  assert.strictEqual(qr.modules[qr.size - 1][0], true);
  // Timing pattern alternates.
  assert.strictEqual(qr.modules[6][8], true);
  assert.strictEqual(qr.modules[6][9], false);
  const svg = qrSvg(uri, { label: 'Two-factor setup QR code' });
  assert.match(svg, /^<svg /);
  assert.match(svg, /aria-label="Two-factor setup QR code"/);
  assert.ok(!svg.includes(uri), 'secret URI is not embedded as text');
  assert.throws(() => encodeQr('x'.repeat(200)), /too long/);
});

async function spawnApp(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-2fa-'));
  const port = 4100 + Math.floor(Math.random() * 500);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      ADMIN_EMAILS: 'admin@example.com',
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
      OPENAI_API_KEY: '',
      EMAIL_PROVIDER: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const call = async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.getSetCookie
      ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      setCookie,
      cookie: setCookie.map((c) => c.split(';')[0]).join('; '),
    };
  };
  return { base, call, dataDir };
}

test('2fa end to end: setup, challenge, recovery, disable, admin reset', async (t) => {
  const { call, dataDir } = await spawnApp(t);
  const signup = async (email) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name: 'Cam', company: 'Co' },
    });
    assert.strictEqual(r.status, 201, email);
    return r;
  };
  const admin = await signup('admin@example.com');
  const user = await signup('user@example.com');
  const userId = user.data.user.id;
  assert.strictEqual(user.data.user.twoFactorEnabled, false);

  // Setup needs login and the right password.
  assert.strictEqual((await call('POST', '/api/account/2fa/setup',
    { body: { password: 'password123' } })).status, 401);
  assert.strictEqual((await call('POST', '/api/account/2fa/setup',
    { cookie: user.cookie, body: { password: 'wrong-password' } })).status, 401);
  const setup = await call('POST', '/api/account/2fa/setup',
    { cookie: user.cookie, body: { password: 'password123' } });
  assert.strictEqual(setup.status, 200);
  assert.strictEqual(setup.data.secret.length, 32);
  assert.match(setup.data.qrSvg, /^<svg /);
  assert.match(setup.data.otpauthUrl, /^otpauth:\/\/totp\//);
  const secret = setup.data.secret;

  // Wrong enable code, then the real one.
  assert.strictEqual((await call('POST', '/api/account/2fa/enable',
    { cookie: user.cookie, body: { code: '000000' } })).status, 401);
  const enableCode = totp.totp(secret);
  const enable = await call('POST', '/api/account/2fa/enable',
    { cookie: user.cookie, body: { code: enableCode } });
  assert.strictEqual(enable.status, 200);
  assert.strictEqual(enable.data.user.twoFactorEnabled, true);
  assert.strictEqual(enable.data.user.recoveryCodesRemaining, 10);
  const recoveryCodes = enable.data.recoveryCodes;
  assert.strictEqual(recoveryCodes.length, 10);

  // Plain secret and recovery codes never hit the store file.
  const stored = fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');
  assert.ok(!stored.includes(secret), 'plain TOTP secret is not stored');
  for (const code of recoveryCodes) {
    assert.ok(!stored.includes(code), 'plain recovery code is not stored');
    assert.ok(stored.includes(totp.hashRecoveryCode(code)),
      'recovery code hash is stored');
  }
  // Status endpoints never leak the secret.
  const me = await call('GET', '/api/auth/me', { cookie: user.cookie });
  assert.strictEqual(me.data.user.twoFactorEnabled, true);
  assert.ok(!JSON.stringify(me.data).includes(secret));

  // Setup again while on is a conflict.
  assert.strictEqual((await call('POST', '/api/account/2fa/setup',
    { cookie: user.cookie, body: { password: 'password123' } })).status, 409);

  // Login now stops at the challenge: no session cookie yet.
  await call('POST', '/api/auth/logout', { cookie: user.cookie });
  const login = await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'password123' },
  });
  assert.strictEqual(login.status, 200);
  assert.strictEqual(login.data.twoFactorRequired, true);
  assert.ok(login.cookie.includes('nautilus_2fa='));
  assert.ok(!login.cookie.includes('nautilus_session='),
    'password alone does not start a session');
  assert.strictEqual((await call('GET', '/api/auth/me',
    { cookie: login.cookie })).status, 401);

  // The setup code cannot be replayed at login; a recovery code works.
  assert.strictEqual((await call('POST', '/api/auth/login/2fa',
    { cookie: login.cookie, body: { code: enableCode } })).status, 401,
    'replayed setup code is rejected');
  const recoveryLogin = await call('POST', '/api/auth/login/2fa',
    { cookie: login.cookie, body: { code: recoveryCodes[0] } });
  assert.strictEqual(recoveryLogin.status, 200);
  assert.ok(recoveryLogin.cookie.includes('nautilus_session='));
  assert.strictEqual(recoveryLogin.data.user.recoveryCodesRemaining, 9);
  const session = recoveryLogin.cookie;

  // Recovery codes are single-use.
  await call('POST', '/api/auth/logout', { cookie: session });
  const login2 = await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'password123' },
  });
  assert.strictEqual((await call('POST', '/api/auth/login/2fa',
    { cookie: login2.cookie, body: { code: recoveryCodes[0] } })).status, 401,
    'used recovery code is dead');
  // Next-step authenticator code (inside the drift window) logs in.
  const nextCode = totp.hotp(secret, totp.counterFor(Date.now()) + 1);
  const totpLogin = await call('POST', '/api/auth/login/2fa',
    { cookie: login2.cookie, body: { code: nextCode } });
  assert.strictEqual(totpLogin.status, 200);
  const session2 = totpLogin.cookie;

  // Regenerate recovery codes: password plus a recovery code.
  const regen = await call('POST', '/api/account/2fa/recovery-codes', {
    cookie: session2,
    body: { password: 'password123', code: recoveryCodes[1] },
  });
  assert.strictEqual(regen.status, 200);
  assert.strictEqual(regen.data.recoveryCodes.length, 10);
  assert.strictEqual(regen.data.user.recoveryCodesRemaining, 10);
  const newCodes = regen.data.recoveryCodes;

  // Disable needs password and a valid code; old codes are dead.
  assert.strictEqual((await call('POST', '/api/account/2fa/disable', {
    cookie: session2,
    body: { password: 'wrong-password', code: newCodes[0] },
  })).status, 401);
  assert.strictEqual((await call('POST', '/api/account/2fa/disable', {
    cookie: session2,
    body: { password: 'password123', code: recoveryCodes[2] },
  })).status, 401, 'replaced recovery code no longer works');
  const disable = await call('POST', '/api/account/2fa/disable', {
    cookie: session2,
    body: { password: 'password123', code: newCodes[0] },
  });
  assert.strictEqual(disable.status, 200);
  assert.strictEqual(disable.data.user.twoFactorEnabled, false);
  await call('POST', '/api/auth/logout', { cookie: session2 });
  const plainLogin = await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'password123' },
  });
  assert.strictEqual(plainLogin.status, 200);
  assert.ok(plainLogin.cookie.includes('nautilus_session='),
    'password alone works again after disable');

  // Turn it back on, then admin reset rescues a locked-out user.
  const setup2 = await call('POST', '/api/account/2fa/setup', {
    cookie: plainLogin.cookie, body: { password: 'password123' },
  });
  const enable2 = await call('POST', '/api/account/2fa/enable', {
    cookie: plainLogin.cookie,
    body: { code: totp.totp(setup2.data.secret) },
  });
  assert.strictEqual(enable2.status, 200);
  assert.strictEqual((await call('POST',
    '/api/admin/users/' + userId + '/reset-2fa',
    { cookie: plainLogin.cookie })).status, 403, 'non-admin cannot reset');
  assert.strictEqual((await call('POST',
    '/api/admin/users/' + userId + '/reset-2fa')).status, 401);
  const detail = await call('GET', '/api/admin/users/' + userId,
    { cookie: admin.cookie });
  assert.strictEqual(detail.data.customer.twoFactorEnabled, true);
  assert.strictEqual(detail.data.customer.recoveryCodesRemaining, 10);
  const reset = await call('POST',
    '/api/admin/users/' + userId + '/reset-2fa', { cookie: admin.cookie });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.data.twoFactorEnabled, false);
  await call('POST', '/api/auth/logout', { cookie: plainLogin.cookie });
  const rescued = await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'password123' },
  });
  assert.strictEqual(rescued.status, 200);
  assert.ok(rescued.cookie.includes('nautilus_session='),
    'password alone works after admin reset');
});

test('2fa UI: login challenge step, dashboard card, admin reset', () => {
  const login = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
  assert.match(login, /two-factor-field/);
  assert.match(login, /\/api\/auth\/login\/2fa/);
  assert.match(login, /twoFactorRequired/);
  const dashboard = fs.readFileSync(
    path.join(root, 'public/dashboard.html'), 'utf8');
  assert.match(dashboard, /Two-factor authentication/);
  assert.match(dashboard, /\/api\/account\/2fa\/setup/);
  assert.match(dashboard, /\/api\/account\/2fa\/enable/);
  assert.match(dashboard, /\/api\/account\/2fa\/disable/);
  assert.match(dashboard, /Save these recovery codes now/);
  const admin = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
  assert.match(admin, /detail-reset-2fa/);
  assert.match(admin, /reset-2fa/);
  for (const html of [login, dashboard, admin]) {
    assert.ok(!html.includes('\u2014'), 'no em dashes');
  }
});
