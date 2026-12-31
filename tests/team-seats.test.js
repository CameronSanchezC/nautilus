// Team seats: invites, roles, shared plan/usage/history, seat limits.
// Run: node --test tests/team-seats.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('../lib/auth');
const { enableAuthenticator, completeLogin } = require('./helpers/two-factor');
const emailLib = require('../lib/email');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('team UI, landing seats, invite email, no em dashes', () => {
  const dash = read('public/dashboard.html');
  for (const line of [
    'data-nav="team"',
    'data-section="team"',
    'id="team-invite-email"',
    'id="team-invite-role"',
    '#team-invite-role,[data-team-role]{min-height:52px',
    'id="team-leave"',
    'fetch("/api/team")',
    '"/api/team/invites"',
    'Only the account owner',
  ]) assert.ok(dash.includes(line), 'dashboard: ' + line);
  assert.ok(!dash.includes('—'), 'dashboard: no em dash');

  const accept = read('public/accept-invite.html');
  for (const line of ['/api/team/invite?token=', '/api/team/accept']) {
    assert.ok(accept.includes(line), 'accept page: ' + line);
  }
  assert.ok(!accept.includes('—'), 'accept page: no em dash');

  const landing = read('public/index.html');
  for (const line of ['No team seats', '10 team seats', '25 team seats',
    '100 team seats']) {
    assert.ok(landing.includes(line), 'landing: ' + line);
  }
  assert.ok(!landing.includes('Team seats<span class="soon">'),
    'landing: seats no longer coming soon');

  const invite = emailLib.teamInviteEmail({
    inviterName: 'Cam', company: 'Example Co', role: 'admin',
    inviteUrl: 'https://app.nautiluscx.com/accept-invite?token=x',
  });
  assert.match(invite.subject, /Example Co team/);
  assert.match(invite.text, /as an admin/);
  assert.ok(!invite.text.includes('—'), 'invite email: no em dash');
  assert.ok(emailLib.listEmailTemplates().some((t) => t.id === 'teamInvite'));

  for (const file of ['server.js', 'lib/store.js', 'lib/email.js',
    'README.md', 'public/admin.html']) {
    assert.ok(!read(file).includes('—'), file + ': no em dash');
  }
});

test('invites, roles, shared usage, limits, removal', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-team-'));
  const passwordHash = await auth.hashPassword('password123');
  const now = new Date().toISOString();
  const mkUser = (id, email, name, extra = {}) => ({
    id, email, password_hash: passwordHash, name, company: 'Example Co',
    plan: 'free', checks_limit: 20, is_suspended: false,
    email_verified_at: now, created_at: now, ...extra,
  });
  // Owner already used 19 of 20 free checks.
  const checks = [];
  for (let i = 0; i < 19; i++) {
    checks.push({
      id: 'owner-check-' + i, user_id: 'owner-1',
      email: 'owner@example.com', verdict: 'likely_real', risk: 5,
      claim_context: 'owner claim ' + i, result_json: null,
      source: 'dashboard', ticket_id: '', created_at: now,
    });
  }
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
    unlocks: [], waitlist: [], sessions: [], checks,
    checkFeedback: [], userCheckFeedback: [], apiKeys: [],
    gorgiasConnections: [], emailLogs: [], totpChallenges: [],
    demoCapHits: [], notificationEvents: [], teamInvites: [], settings: {},
    users: [
      mkUser('admin-1', 'admin@example.com', 'Site Admin'),
      mkUser('owner-1', 'owner@example.com', 'Olivia Owner',
        { plan: 'starter' }),
      mkUser('free-1', 'free@example.com', 'Fred Free'),
      mkUser('solo-1', 'solo@example.com', 'Solo User', { company: 'Solo Co' }),
    ],
  }));

  const appPort = 31000 + Math.floor(Math.random() * 2000);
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
      EMAIL_PROVIDER: 'none',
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
    const setCookie = res.headers.get('set-cookie');
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: setCookie ? setCookie.split(';')[0] : cookie,
    };
  };
  const login = async (email) => {
    const r = await call('POST', '/api/auth/login', {
      body: { email, password: 'password123' },
    });
    assert.strictEqual(r.status, 200, email + ': ' + JSON.stringify(r.data));
    if (r.data.twoFactorRequired) return completeLogin(call, r, email);
    if (r.data.twoFactorSetupRequired) {
      await enableAuthenticator(call, r.cookie, email);
    }
    return r;
  };
  const tokenOf = (url) => new URL(url).searchParams.get('token');

  const owner = await login('owner@example.com');
  assert.strictEqual(owner.data.user.team.role, 'owner');
  assert.strictEqual(owner.data.user.team.seatLimit, 10);

  // Free is owner only: no team seats, invite form hidden server-side.
  const freeUser = await login('free@example.com');
  assert.strictEqual(freeUser.data.user.team.seatLimit, 1);
  const freeTeam = await call('GET', '/api/team', { cookie: freeUser.cookie });
  assert.strictEqual(freeTeam.data.canInvite, false);
  const freeInvite = await call('POST', '/api/team/invites', {
    cookie: freeUser.cookie,
    body: { email: 'teammate@example.com', role: 'member' },
  });
  assert.strictEqual(freeInvite.status, 403);
  assert.strictEqual(freeInvite.data.code, 'upgrade_required');

  // The site admin's own Free account gets no seat exception either.
  const freeSiteAdmin = await login('admin@example.com');
  assert.strictEqual(freeSiteAdmin.data.user.isAdmin, true);
  assert.strictEqual(freeSiteAdmin.data.user.plan, 'free');
  assert.strictEqual(freeSiteAdmin.data.user.team.seatLimit, 1);
  const siteAdminTeam = await call('GET', '/api/team', {
    cookie: freeSiteAdmin.cookie,
  });
  assert.strictEqual(siteAdminTeam.data.seatLimit, 1);
  assert.strictEqual(siteAdminTeam.data.canInvite, false);
  const siteAdminInvite = await call('POST', '/api/team/invites', {
    cookie: freeSiteAdmin.cookie,
    body: { email: 'teammate@example.com', role: 'member' },
  });
  assert.strictEqual(siteAdminInvite.status, 403);
  assert.strictEqual(siteAdminInvite.data.code, 'upgrade_required');

  // Work emails only: personal domains blocked for invite, demo, signup.
  const personalInvite = await call('POST', '/api/team/invites', {
    cookie: owner.cookie,
    body: { email: 'someone@gmail.com', role: 'member' },
  });
  assert.strictEqual(personalInvite.status, 400);
  assert.strictEqual(personalInvite.data.code, 'work_email_required');
  const personalDemo = await call('POST', '/api/unlock', {
    body: { email: 'someone@yahoo.com' },
  });
  assert.strictEqual(personalDemo.status, 400);
  assert.strictEqual(personalDemo.data.code, 'work_email_required');
  const personalSignup = await call('POST', '/api/auth/signup', {
    body: { name: 'Pat', company: 'Pat Co',
      email: 'pat@outlook.com', password: 'password123' },
  });
  assert.strictEqual(personalSignup.status, 400);
  assert.strictEqual(personalSignup.data.code, 'work_email_required');

  // Invite a member and an admin on Starter (10 seats total).
  const inviteMember = await call('POST', '/api/team/invites', {
    cookie: owner.cookie,
    body: { email: 'member@example.com', role: 'member' },
  });
  assert.strictEqual(inviteMember.status, 201, JSON.stringify(inviteMember.data));
  assert.strictEqual(inviteMember.data.team.seatsUsed, 2);
  const memberToken = tokenOf(inviteMember.data.inviteUrl);
  assert.ok(memberToken);

  const preview = await call('GET',
    '/api/team/invite?token=' + encodeURIComponent(memberToken));
  assert.strictEqual(preview.status, 200);
  assert.strictEqual(preview.data.invite.company, 'Example Co');
  assert.strictEqual(preview.data.invite.accountExists, false);

  // Accept as a brand new account.
  const member = await call('POST', '/api/team/accept', {
    body: { token: memberToken, name: 'Mia Member', password: 'password123' },
  });
  assert.strictEqual(member.status, 201, JSON.stringify(member.data));
  assert.strictEqual(member.data.user.team.role, 'member');
  assert.strictEqual(member.data.user.plan, 'starter');
  assert.strictEqual(member.data.user.company, 'Example Co');
  assert.strictEqual(member.data.user.emailVerified, true);
  assert.strictEqual(member.data.twoFactorSetupRequired, true,
    'new seat lands on two-factor setup first');
  await enableAuthenticator(call, member.cookie, 'member@example.com');

  // Invite is single-use.
  const reuse = await call('POST', '/api/team/accept', {
    body: { token: memberToken, name: 'Again', password: 'password123' },
  });
  assert.strictEqual(reuse.status, 400);

  // Shared usage and history: member sees the owner's 19 checks.
  const memberDash = await call('GET', '/api/dashboard',
    { cookie: member.cookie });
  assert.strictEqual(memberDash.data.usage.used, 19);
  assert.strictEqual(memberDash.data.usage.limit, 20);
  assert.strictEqual(memberDash.data.checks.length, 19);
  assert.strictEqual(memberDash.data.checks[0].checkedByEmail,
    'owner@example.com');

  // Member can report feedback on a team check.
  const feedback = await call('POST',
    '/api/checks/owner-check-0/feedback',
    { cookie: member.cookie, body: { label: 'correct', note: '' } });
  assert.strictEqual(feedback.status, 200, JSON.stringify(feedback.data));

  // Member gates: no invites, billing, keys, or company edits.
  for (const [method, apiPath, body] of [
    ['POST', '/api/team/invites', { email: 'x@example.com', role: 'member' }],
    ['POST', '/api/billing/checkout', { plan: 'starter' }],
    ['POST', '/api/billing/portal', {}],
    ['GET', '/api/keys', undefined],
    ['POST', '/api/account/profile', { name: 'Mia', company: 'Hacked Co' }],
  ]) {
    const r = await call(method, apiPath, { cookie: member.cookie, body });
    assert.strictEqual(r.status, 403, method + ' ' + apiPath);
  }
  // Member team view hides pending invites.
  const memberTeam = await call('GET', '/api/team', { cookie: member.cookie });
  assert.strictEqual(memberTeam.data.members.length, 2);
  assert.deepStrictEqual(memberTeam.data.invites, []);
  assert.strictEqual(memberTeam.data.canManage, false);

  // Invite an admin (third seat), fill the rest, then the limit bites.
  const inviteAdmin = await call('POST', '/api/team/invites', {
    cookie: owner.cookie,
    body: { email: 'teammate-admin@example.com', role: 'admin' },
  });
  assert.strictEqual(inviteAdmin.status, 201);
  for (let i = 0; i < 7; i++) {
    const fill = await call('POST', '/api/team/invites', {
      cookie: owner.cookie,
      body: { email: 'fill' + i + '@example.com', role: 'member' },
    });
    assert.strictEqual(fill.status, 201, 'fill seat ' + i);
  }
  const overLimit = await call('POST', '/api/team/invites', {
    cookie: owner.cookie,
    body: { email: 'eleventh@example.com', role: 'member' },
  });
  assert.strictEqual(overLimit.status, 409);
  assert.strictEqual(overLimit.data.code, 'seat_limit_reached');

  // Resend rotates the token; the old link dies.
  const adminInviteId = inviteAdmin.data.invite.id;
  const oldAdminToken = tokenOf(inviteAdmin.data.inviteUrl);
  const resent = await call('POST',
    '/api/team/invites/' + adminInviteId + '/resend',
    { cookie: owner.cookie, body: {} });
  assert.strictEqual(resent.status, 200);
  const adminToken = tokenOf(resent.data.inviteUrl);
  assert.notStrictEqual(adminToken, oldAdminToken);
  const stale = await call('POST', '/api/team/accept', {
    body: { token: oldAdminToken, name: 'Stale', password: 'password123' },
  });
  assert.strictEqual(stale.status, 400);

  const teamAdmin = await call('POST', '/api/team/accept', {
    body: { token: adminToken, name: 'Adam Admin', password: 'password123' },
  });
  assert.strictEqual(teamAdmin.status, 201, JSON.stringify(teamAdmin.data));
  assert.strictEqual(teamAdmin.data.user.team.role, 'admin');
  await enableAuthenticator(call, teamAdmin.cookie,
    'teammate-admin@example.com');

  // Admin cannot change roles; owner can.
  const memberId = member.data.user.id;
  const adminRoleTry = await call('POST',
    '/api/team/members/' + memberId + '/role',
    { cookie: teamAdmin.cookie, body: { role: 'admin' } });
  assert.strictEqual(adminRoleTry.status, 403);
  const promoted = await call('POST',
    '/api/team/members/' + memberId + '/role',
    { cookie: owner.cookie, body: { role: 'admin' } });
  assert.strictEqual(promoted.status, 200);
  assert.strictEqual(
    promoted.data.team.members.find((m) => m.id === memberId).role, 'admin');
  const demoted = await call('POST',
    '/api/team/members/' + memberId + '/role',
    { cookie: owner.cookie, body: { role: 'member' } });
  assert.strictEqual(demoted.status, 200);

  // Shared pool: one more check anywhere would hit the limit. Seed
  // the 20th via the member hitting analyze at 19 used is allowed to
  // start, so instead verify the pool counts both: owner dashboard
  // still 19, and after removal the member is standalone.
  const ownerDash = await call('GET', '/api/dashboard',
    { cookie: owner.cookie });
  assert.strictEqual(ownerDash.data.usage.used, 19);

  // Admin removes the member; member becomes own Free account.
  const removed = await call('POST',
    '/api/team/members/' + memberId + '/remove',
    { cookie: teamAdmin.cookie, body: {} });
  assert.strictEqual(removed.status, 200, JSON.stringify(removed.data));
  assert.strictEqual(removed.data.team.members.length, 2);
  const memberMe = await call('GET', '/api/auth/me',
    { cookie: member.cookie });
  assert.strictEqual(memberMe.data.user.team.role, 'owner');
  assert.strictEqual(memberMe.data.usage.used, 0);

  // Existing account invite: must log in first, then accept.
  const inviteSolo = await call('POST', '/api/team/invites', {
    cookie: owner.cookie,
    body: { email: 'solo@example.com', role: 'member' },
  });
  assert.strictEqual(inviteSolo.status, 201, JSON.stringify(inviteSolo.data));
  const soloToken = tokenOf(inviteSolo.data.inviteUrl);
  const soloAnon = await call('POST', '/api/team/accept', {
    body: { token: soloToken, name: 'Solo', password: 'password123' },
  });
  assert.strictEqual(soloAnon.status, 409);
  assert.strictEqual(soloAnon.data.code, 'login_first');
  const solo = await login('solo@example.com');
  const soloJoined = await call('POST', '/api/team/accept', {
    cookie: solo.cookie, body: { token: soloToken },
  });
  assert.strictEqual(soloJoined.status, 200, JSON.stringify(soloJoined.data));
  assert.strictEqual(soloJoined.data.user.team.role, 'member');
  assert.strictEqual(soloJoined.data.user.company, 'Example Co');

  // Leave team returns to a standalone free account.
  const left = await call('POST', '/api/team/leave',
    { cookie: solo.cookie, body: {} });
  assert.strictEqual(left.status, 200);
  assert.strictEqual(left.data.user.team.role, 'owner');

  // Revoking a pending invite frees the seat.
  const inviteTemp = await call('POST', '/api/team/invites', {
    cookie: owner.cookie,
    body: { email: 'temp@example.com', role: 'member' },
  });
  assert.strictEqual(inviteTemp.status, 201);
  const revoked = await call('DELETE',
    '/api/team/invites/' + inviteTemp.data.invite.id,
    { cookie: owner.cookie });
  assert.strictEqual(revoked.status, 200);
  assert.strictEqual(revoked.data.team.invites.length, 7);

  // Admin overview counts customers, not seats: site admin, owner,
  // free user, and the two detached seats (member, solo) are owners (5),
  // while the team admin seat is not a customer.
  const siteAdmin = await login('admin@example.com');
  const overview = await call('GET', '/api/admin/overview',
    { cookie: siteAdmin.cookie });
  assert.strictEqual(overview.status, 200);
  assert.strictEqual(overview.data.totals.users, 5,
    JSON.stringify(overview.data.totals));
  assert.ok(!overview.data.users.some(
    (u) => u.email === 'teammate-admin@example.com'));
  const detail = await call('GET',
    '/api/admin/users/' + owner.data.user.id,
    { cookie: siteAdmin.cookie });
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(detail.data.customer.team.members.length, 2);
  assert.strictEqual(detail.data.customer.usageThisMonth, 19);
});
