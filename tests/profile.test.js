// Editable profile tests: owners edit name/company; admins also edit email.
// Run: node --test tests/profile.test.js
// Admin drawer edits a customer; the owner edits their own account.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('admin drawer edits email; dashboard email stays read-only', () => {
  const admin = read('public/admin.html');
  for (const line of [
    'id="detail-name"',
    'id="detail-company"',
    'id="detail-email"',
    'type="email"',
    'maxlength="254"',
    'Changing this changes the login email. Existing sessions stay signed in.',
    'id="detail-edit-profile"',
    'Edit profile',
    'id="detail-cancel-profile"',
    'id="detail-save-profile"',
    'Save profile',
    '<input id="detail-name" readonly',
    '<input id="detail-company" readonly',
    '<input id="detail-email" readonly',
    'class="profile-value" id="detail-name-value"',
    'id="detail-company-value"',
    'id="detail-email-value"',
    'style="display:none" value="',
    '$(fid + "-value").style.display = editing ? "none" : "";',
    '$(fid).style.display = editing ? "" : "none";',
    'function setProfileEditing(editing)',
    '$("detail-cancel-profile").addEventListener("click"',
    '$("detail-email").value = c.email || "";',
    '"/api/admin/users/" + encodeURIComponent(id) + "/profile"',
    'maxlength="120"',
    'class="profile-rows"',
    '<div class="profile-head"><h3>Profile</h3>',
    'class="btn btn-ghost btn-xs" type="button" id="detail-edit-profile">Edit profile</button></div>',
    '.profile-head{display:flex;align-items:center;justify-content:space-between',
    '.btn-xs{min-height:32px;padding:5px 14px;font-size:13px',
    'class="btn btn-ghost btn-xs" type="button" id="detail-cancel-profile"',
    'class="btn btn-xs" type="button" id="detail-save-profile"',
    'id="detail-profile-actions" style="display:none"',
    'class="profile-row field"><label for="detail-name">Name</label>',
    'class="profile-row field"><label for="detail-company">Company</label>',
    'class="profile-row field"><label for="detail-email">Email (login)</label>',
    'class="profile-cell"',
    '.profile-row{display:grid;grid-template-columns:150px minmax(0,1fr)',
    '.drawer-body dl{grid-template-columns:150px minmax(0,1fr)}',
  ]) assert.ok(admin.includes(line), 'admin: ' + line);
  assert.ok(admin.indexOf('id="detail-edit-profile"') < admin.indexOf('class="profile-rows"'),
    'admin: edit button sits in the profile heading row');
  assert.ok(admin.includes('{ name: name, company: company, email: email }'),
    'admin: save sends email');
  assert.ok(!admin.includes('—'), 'admin: no em dash');

  const dash = read('public/dashboard.html');
  for (const line of [
    'id="acc-name-input"',
    'id="acc-company-input"',
    'id="acc-edit-profile"',
    'Edit profile',
    'id="acc-cancel-profile"',
    'id="acc-save-profile"',
    'Save profile',
    '<input id="acc-name-input" readonly',
    '<input id="acc-company-input" readonly',
    'class="profile-value" id="acc-name-value"',
    'id="acc-company-value"',
    '$("acc-name-input").style.display = editing ? "" : "none";',
    '$("acc-name-value").style.display = editing ? "none" : "";',
    '$("acc-company-value").textContent = savedProfile.company || "Not set";',
    'function setProfileEditing(editing)',
    '$("acc-cancel-profile").addEventListener("click"',
    '$("acc-name-input").value = savedProfile.name;',
    'setProfileEditing(false);',
    'fetch("/api/account/profile"',
    'To change your login email, contact <a href="mailto:support@nautiluscx.com">support@nautiluscx.com</a>.',
    'maxlength="120"',
    '<div class="profile-head">',
    'class="btn btn-ghost btn-xs" type="button" id="acc-edit-profile">Edit profile</button>',
    '.profile-head{display:flex;align-items:center;justify-content:space-between',
    '.btn-xs,.billing-actions .btn-xs{min-height:32px;padding:5px 14px;font-size:13px',
    'class="btn btn-ghost btn-xs" type="button" id="acc-cancel-profile"',
    'class="btn btn-xs" type="button" id="acc-save-profile"',
    'id="acc-profile-actions" style="margin-top:0;display:none"',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  assert.ok(dash.indexOf('id="acc-edit-profile"') < dash.indexOf('id="acc-name-input"'),
    'dashboard: edit button sits in the account heading row');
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

test('profile edits: owner limits, admin email, sessions, uniqueness', async (t) => {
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
      INTEGRATION_SECRET_KEY: 'test-integration-secret',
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
    await enableAuthenticator(call, r.cookie, email);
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

  // A non-admin cannot use the admin endpoint on anyone, including
  // to change an email. Unauthenticated is rejected too.
  assert.strictEqual((await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: other.cookie, body: { email: 'hijack@example.com' },
    })).status, 403);
  assert.strictEqual((await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      body: { email: 'hijack@example.com' },
    })).status, 401);

  // Admin edits name/company and may resave the customer's own email
  // in another case; uniqueness excludes the target account.
  const byAdmin = await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: admin.cookie,
      body: { name: 'Cam Sanchez', company: 'Ghost Lifestyle',
        email: ' USER@example.com ' },
    });
  assert.strictEqual(byAdmin.status, 200);
  assert.strictEqual(byAdmin.data.user.name, 'Cam Sanchez');
  assert.strictEqual(byAdmin.data.user.company, 'Ghost Lifestyle');
  assert.strictEqual(byAdmin.data.user.email, 'user@example.com');

  // Another account's email is a case-insensitive duplicate, and
  // invalid/non-text emails are rejected without changing anything.
  const duplicate = await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: admin.cookie, body: { email: 'OTHER@example.com' },
    });
  assert.strictEqual(duplicate.status, 409);
  assert.match(duplicate.data.error, /already uses that email/);
  for (const [body, label] of [
    [{ email: 'not-an-email' }, 'invalid email'],
    [{ email: '' }, 'blank email'],
    [{ email: 42 }, 'non-text email'],
    [{ email: 'a'.repeat(243) + '@example.com' }, 'overlong email'],
  ]) {
    const bad = await call(
      'POST', '/api/admin/users/' + userId + '/profile',
      { cookie: admin.cookie, body });
    assert.strictEqual(bad.status, 400, label);
    assert.ok(bad.data.error, label);
  }

  // Admin changes the login email; it is normalized to lowercase.
  const emailChanged = await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: admin.cookie, body: { email: ' New.User@Example.COM ' },
    });
  assert.strictEqual(emailChanged.status, 200);
  assert.strictEqual(emailChanged.data.user.email, 'new.user@example.com');
  assert.strictEqual(emailChanged.data.user.name, 'Cam Sanchez');
  assert.strictEqual(emailChanged.data.user.company, 'Ghost Lifestyle');

  // Admin detail and overview search see the new profile/email.
  const detail = await call('GET', '/api/admin/users/' + userId,
    { cookie: admin.cookie });
  assert.strictEqual(detail.data.customer.name, 'Cam Sanchez');
  assert.strictEqual(detail.data.customer.company, 'Ghost Lifestyle');
  assert.strictEqual(detail.data.customer.email, 'new.user@example.com');
  const overview = await call('GET',
    '/api/admin/overview?q=' + encodeURIComponent('new.user@example.com'),
    { cookie: admin.cookie });
  assert.ok(overview.data.users.some(
    (u) => String(u.id) === String(userId)), 'search finds new email');

  // The pre-change session is preserved and sees the new email.
  const me = await call('GET', '/api/auth/me', { cookie: user.cookie });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.data.user.name, 'Cam Sanchez');
  assert.strictEqual(me.data.user.email, 'new.user@example.com');

  // Future logins use the new email with the same password; the old
  // email no longer logs in.
  const oldLogin = await call('POST', '/api/auth/login', {
    body: { email: 'user@example.com', password: 'password123' },
  });
  assert.strictEqual(oldLogin.status, 401);
  const loginChallenge = await call('POST', '/api/auth/login', {
    body: { email: 'new.user@example.com', password: 'password123' },
  });
  assert.strictEqual(loginChallenge.status, 200);
  assert.strictEqual(loginChallenge.data.twoFactorRequired, true);
  const login = await completeLogin(call, loginChallenge,
    'user@example.com');
  assert.strictEqual(login.data.user.email, 'new.user@example.com');

  // Changing an admin account away from ADMIN_EMAILS is blocked so
  // the admin cannot lock themself out by accident.
  const adminLockout = await call(
    'POST', '/api/admin/users/' + admin.data.user.id + '/profile', {
      cookie: admin.cookie, body: { email: 'admin-new@example.com' },
    });
  assert.strictEqual(adminLockout.status, 400);
  assert.match(adminLockout.data.error, /remove admin access/);

  // Admin validation and missing user.
  assert.strictEqual((await call(
    'POST', '/api/admin/users/' + userId + '/profile', {
      cookie: admin.cookie, body: { name: '' },
    })).status, 400);
  assert.strictEqual((await call(
    'POST', '/api/admin/users/nope/profile', {
      cookie: admin.cookie, body: { email: 'ghost@example.com' },
    })).status, 404);
});
