// Editable profile tests: name and company only, email read-only.
// Run: node --test tests/profile.test.js
// Admin drawer edits a customer; the owner edits their own account.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('admin drawer and dashboard expose name/company profile forms', () => {
  const admin = read('public/admin.html');
  for (const line of [
    'id="detail-name"',
    'id="detail-company"',
    'id="detail-save-profile"',
    'Save profile',
    '"/api/admin/users/" + encodeURIComponent(id) + "/profile"',
    'maxlength="120"',
  ]) assert.ok(admin.includes(line), 'admin: ' + line);
  assert.ok(!admin.includes('id="detail-email"'),
    'admin: email is not an editable input');
  assert.ok(!admin.includes('—'), 'admin: no em dash');

  const dash = read('public/dashboard.html');
  for (const line of [
    'id="acc-name-input"',
    'id="acc-company-input"',
    'id="acc-save-profile"',
    'Save profile',
    'fetch("/api/account/profile"',
    'Email is your login and cannot be changed here.',
    'maxlength="120"',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  assert.ok(!dash.includes('id="acc-email-input"'),
    'dashboard: email is not an editable input');
  assert.ok(!dash.includes('—'), 'dashboard: no em dash');

  const server = read('server.js');
  assert.ok(server.includes("'/api/account/profile'"));
  assert.ok(server.includes('handleAdminUpdateProfile'));
  assert.ok(!server.includes('—'), 'server: no em dash');
  assert.ok(!read('lib/store.js').includes('—'), 'store: no em dash');
  assert.ok(!read('README.md').includes('—'), 'readme: no em dash');
});

test('profile edits: owner, admin, validation, email never changes', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-profile-'));
  const appPort = 27000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: '',
      ADMIN_EMAILS: 'admin@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  const base = 'http://127.0.0.1:' + appPort;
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
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: (res.headers.get('set-cookie') || '').split(';')[0],
    };
  };
  const signup = async (email, name, company) => {
    const r = await call('POST', '/api/auth/signup', {
      body: { email, password: 'password123', name, company },
    });
    assert.strictEqual(r.status, 201, email);
    return r;
  };

  const admin = await signup('admin@example.com', 'Admin', 'Nautilus');
  const user = await signup('user@example.com', 'Old Name', 'tt');
  const other = await signup('other@example.com', 'Other', 'Other Co');
  const userId = user.data.user.id;

  // Unauthenticated owner edit is rejected.
  assert.strictEqual((await call('POST', '/api/account/profile', {
    body: { name: 'Nope' },
  })).status, 401);

  // Owner edits own name and company; whitespace is trimmed/collapsed
  // and a smuggled email field changes nothing.
  const own = await call('POST', '/api/account/profile', {
    cookie: user.cookie,
    body: {
      name: '  Cameron   Sanchez ',
      company: ' GHOST ',
      email: 'attacker@example.com',
    },
  });
  assert.strictEqual(own.status, 200);
  assert.strictEqual(own.data.user.name, 'Cameron Sanchez');
  assert.strictEqual(own.data.user.company, 'GHOST');
  assert.strictEqual(own.data.user.email, 'user@example.com');

  // The edit persists and shows on the dashboard payload.
  const dash = await call('GET', '/api/dashboard', { cookie: user.cookie });
  assert.strictEqual(dash.data.user.name, 'Cameron Sanchez');
  assert.strictEqual(dash.data.user.company, 'GHOST');

  // Partial update keeps the other field; company can be cleared.
  const partial = await call('POST', '/api/account/profile', {
    cookie: user.cookie, body: { company: '' },
  });
  assert.strictEqual(partial.status, 200);
  assert.strictEqual(partial.data.user.name, 'Cameron Sanchez');
  assert.strictEqual(partial.data.user.company, '');

  // Validation: blank name, overlong values, non-text, empty body.
  for (const [body, label] of [
    [{ name: '   ' }, 'blank name'],
    [{ name: 'x'.repeat(121) }, 'overlong name'],
    [{ company: 'y'.repeat(121) }, 'overlong company'],
    [{ name: 42 }, 'non-text name'],
    [{ company: null }, 'non-text company'],
    [{}, 'empty body'],
    [{ email: 'only@example.com' }, 'email only'],
  ]) {
    const r = await call('POST', '/api/account/profile',
      { cookie: user.cookie, body });
    assert.strictEqual(r.status, 400, label);
    assert.ok(r.data.error, label);
  }
  // Exactly 120 characters is allowed.
  const maxed = await call('POST', '/api/account/profile', {
    cookie: user.cookie, body: { company: 'z'.repeat(120) },
  });
  assert.strictEqual(maxed.status, 200);
  assert.strictEqual(maxed.data.user.company.length, 120);

  // A non-admin cannot use the admin endpoint on anyone.
  assert.strictEqual((await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: other.cookie, body: { name: 'Hijack' },
    })).status, 403);
  assert.strictEqual((await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      body: { name: 'Hijack' },
    })).status, 401);

  // Admin edits the customer from the drawer endpoint; email in the
  // body is ignored there too.
  const byAdmin = await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: admin.cookie,
      body: { name: 'Cam Sanchez', company: 'Ghost Lifestyle',
        email: 'attacker@example.com' },
    });
  assert.strictEqual(byAdmin.status, 200);
  assert.strictEqual(byAdmin.data.user.name, 'Cam Sanchez');
  assert.strictEqual(byAdmin.data.user.company, 'Ghost Lifestyle');
  assert.strictEqual(byAdmin.data.user.email, 'user@example.com');

  // Admin detail and overview search see the new profile.
  const detail = await call('GET', '/api/admin/users/' + userId,
    { cookie: admin.cookie });
  assert.strictEqual(detail.data.customer.name, 'Cam Sanchez');
  assert.strictEqual(detail.data.customer.company, 'Ghost Lifestyle');
  const overview = await call('GET',
    '/api/admin/overview?q=' + encodeURIComponent('Ghost Lifestyle'),
    { cookie: admin.cookie });
  assert.ok(overview.data.users.some(
    (u) => String(u.id) === String(userId)), 'search finds new company');

  // Owner session still works and sees the admin edit; login email
  // is unchanged.
  const me = await call('GET', '/api/auth/me', { cookie: user.cookie });
  assert.strictEqual(me.data.user.name, 'Cam Sanchez');
  assert.strictEqual(me.data.user.email, 'user@example.com');
  const login = await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'password123' },
  });
  assert.strictEqual(login.status, 200);

  // Admin validation and missing user.
  assert.strictEqual((await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: admin.cookie, body: { name: '' },
    })).status, 400);
  assert.strictEqual((await call(
    'POST', '/api/admin/users/nope/profile', {
      cookie: admin.cookie, body: { name: 'Ghost' },
    })).status, 404);
});
