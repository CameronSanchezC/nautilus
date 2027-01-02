// Dashboard Settings consolidation: company row opens Settings,
// hub rows into the existing sections, old hashes keep working, and
// plan/permission visibility is unchanged.
// Run: node --test tests/settings-nav.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dash = fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');

test('company row opens popup, replacing Billing, Account, Team rows', () => {
  const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
    dash.indexOf('</nav>'));
  assert.ok(sidebar.includes('aria-label="Settings" title="Settings"'));
  assert.ok(sidebar.includes('id="side-company" type="button" aria-haspopup="menu"'));
  assert.ok(sidebar.includes(
    'class="side-item side-mobile-only" type="button" data-nav="settings"'),
    'Settings row is mobile-drawer only; desktop uses company gear');
  assert.ok(sidebar.includes('class="side-company-gear"'));
  assert.ok(!sidebar.includes('aria-label="Account"'),
    'Account no longer a sidebar item');
  for (const nav of ['billing', 'team']) {
    assert.ok(sidebar.includes(
      'class="side-item side-mobile-only" type="button" data-nav="' + nav + '"'),
      nav + ' is a mobile-drawer item only');
  }
  // Home, check, history stay put. Connect > Integrations is a
  // paid-only sidebar item; Night mode and Log out are in Settings.
  for (const nav of ['overview', 'check', 'history', 'integrations']) {
    assert.ok(sidebar.includes('data-nav="' + nav + '"'), nav);
  }
  assert.ok(sidebar.includes('id="side-connect-label" style="display:none"'));
  assert.ok(sidebar.includes('id="side-integrations"'));
  assert.ok(sidebar.includes('id="theme-toggle"'), 'night mode in popup');
  assert.ok(sidebar.includes('id="logout"'), 'log out in popup');
  const hub = dash.slice(dash.indexOf('<aside class="settings-nav"'),
    dash.indexOf('<section class="section" data-section="billing">'));
  assert.ok(!hub.includes('id="theme-toggle"'), 'no night mode hub row');
  assert.ok(!hub.includes('<strong>Night mode</strong>'));
  assert.ok(!hub.includes('id="logout"'), 'no log out hub row');
  assert.ok(sidebar.includes('id="theme-state">Off</span>'));
  assert.ok(sidebar.includes('id="sidebar-collapse"'),
    'collapsible sidebar stays');
});

test('settings left nav reaches every existing feature', () => {
  assert.ok(dash.includes('class="settings-nav" id="settings-nav"'));
  assert.ok(!dash.includes('data-section="settings"'), 'no hub page, nav plus content');
  assert.ok(dash.includes('body.settings-open .sidebar{display:none}'), 'Settings replaces main sidebar');
  assert.ok(dash.includes('body.settings-open main{display:grid;grid-template-columns:240px minmax(0,1fr)'));
  assert.ok(dash.includes('background:var(--bg);border-right:1px solid var(--line)'), 'white settings bar');
  assert.ok(dash.includes('class="settings-back" type="button" data-nav="overview" aria-label="Back to dashboard" title="Back to dashboard"'), 'arrow-only back, accessible name');
  assert.ok(!dash.includes('<span class="settings-nav-text">Back to dashboard</span>'), 'no visible back text');
  assert.ok(dash.includes('.settings-back{display:flex;align-items:center;justify-content:flex-start;width:40px;height:36px'), 'desktop arrow button');
  assert.ok(dash.includes('.settings-back:hover{background:rgba(53,41,31,.06);color:var(--ink)}'), 'hover highlight');
  assert.ok(dash.includes('.settings-nav-item.active{background:#e0ddd4'));
  assert.ok(dash.includes('if (name === "settings") { name = "account"; settingsPage = "profile"; settingsListView = true; }'), 'Settings defaults to Profile on desktop, list on mobile');
  assert.ok(dash.includes('body.settings-open main{display:block;min-height:0}'), 'mobile single column');
  for (const [nav, scroll] of [
    ['account', 'profile-card'],
    ['account', 'two-factor-card'],
    ['account', 'notifications-card'],
    ['account', 'reply-settings-card'],
    ['billing', null],
    ['team', null],
    ['integrations', null],
  ]) {
    assert.ok(dash.includes('data-nav="' + nav + '"'), nav);
    if (scroll) assert.ok(dash.includes('data-scroll="' + scroll + '"'), scroll);
    if (scroll) assert.ok(dash.includes('id="' + scroll + '"'), scroll);
  }
  for (const label of ['Profile', 'Security', 'Notifications',
    'Reply drafts', 'Billing', 'Team', 'Integrations']) {
    assert.ok(dash.includes('<span class="settings-nav-text">' + label + '</span><span class="settings-chev"'), label);
  }
  // Back link returns to the dashboard sidebar.
  for (const page of ['profile','security','notifications','reply','billing','team','integrations']) {
    assert.ok(dash.includes('data-settings-page="' + page + '"'), page);
  }
});

test('old hashes work and company row lights for Settings', () => {
  assert.ok(dash.includes(
    '"settings", "integrations", "billing", "team", "account"'),
    '#account and friends still route');
  assert.ok(dash.includes('var SETTINGS_SECTIONS'));
  assert.ok(dash.includes('var SETTINGS_SECTIONS = ["settings", "account", "billing", "team"];'),
    'integrations lights its own sidebar item');
  assert.ok(dash.includes('name === "billing" || name === "team") ? name'));
  // Settings sections map to navName settings; the company row
  // carries the active state in Settings.
  assert.ok(dash.includes(
    'SETTINGS_SECTIONS.indexOf(name) !== -1 ? "settings" : name'));
  assert.ok(dash.includes('id="side-company" type="button" aria-haspopup="menu"'));
});

test('plan and permission visibility unchanged', () => {
  // Integrations row hidden until plan loads, hidden on Free, locked
  // explanation for member seats on paid plans.
  assert.ok(dash.includes(
    'id="settings-integrations-row" style="display:none"'));
  assert.ok(dash.includes('"settings-integrations-row"'));
  assert.ok(dash.includes('Integrations are managed by owners and admins.'));
  // Reply drafts locked card and team invite form keep their rules.
  assert.ok(dash.includes('id="reply-settings-locked"'));
  assert.ok(dash.includes('Custom reply drafts are on paid plans.'));
  assert.ok(dash.includes('id="team-invite-form" style="display:none"'));
  assert.ok(!dash.includes('—'), 'no em dash');
});


test('no summary card or status text in settings nav, Home rename', () => {
  assert.ok(dash.includes('aria-label="Home" title="Home"'));
  assert.ok(dash.includes('<span class="side-text">Home</span>'));
  assert.ok(!dash.includes('<span class="side-text">Overview</span>'));
  assert.ok(dash.includes('data-nav="overview"'),
    'internal overview route/hash unchanged');
  const nav = dash.slice(dash.indexOf('<aside class="settings-nav"'),
    dash.indexOf('</aside>'));
  assert.ok(!nav.includes('settings-summary'), 'no summary card');
  assert.ok(!nav.includes('settings-row-status'), 'no status text');
  assert.ok(nav.includes('aria-label="Back to dashboard"'));
  assert.ok(!nav.includes('settings-nav-text">Back to dashboard'));
  assert.ok(dash.includes('class="verified-pill" id="acc-email-verified"'));
  assert.ok(!dash.includes('<dt>Email verified</dt>'), 'no split email row');
});

test('every customer settings page uses the compact pattern', () => {
  const account = dash.slice(dash.indexOf('<section class="section" data-section="account">'),
    dash.indexOf('<section class="section" data-section="team">'));
  // Profile: grouped rows, logo upload, no duplicate plan/support.
  for (const line of ['class="profile-rows"', 'id="logo-upload-btn"',
    'id="acc-edit-profile"', 'id="acc-email"', 'id="account-danger-zone"',
    'id="account-team-leave"']) {
    assert.ok(account.includes(line), line);
  }
  for (const gone of ['id="acc-plan"', 'id="acc-support"',
    'id="acc-status"', 'Your scans', 'account-integrations-btn']) {
    assert.ok(!account.includes(gone), 'trimmed: ' + gone);
  }
  // Security, Notifications, Reply: one heading, status first/pills.
  for (const line of ['id="authenticator-status-pill"',
    'id="email-two-factor-status-pill"']) {
    assert.ok(account.includes(line), line);
  }
  assert.ok(!account.includes('<div class="kicker">Profile</div>'), 'no duplicate card title');
  assert.ok(!account.includes('<h2 style="margin:0 0 6px">Security</h2>'), 'one heading only');
  assert.ok(!account.includes('<h2 style="margin:0 0 6px">Notifications</h2>'));
  assert.ok(!account.includes('<h2 style="margin:0 0 6px">Reply drafts</h2>'));
  assert.ok(!account.includes('<div class="kicker">Security</div>'));
  assert.ok(!account.includes('<div class="kicker">Notifications</div>'));
  assert.ok(!account.includes('<div class="kicker">Reply drafts</div>'));
  // Billing, Team, Integrations: status first, small subheads.
  for (const line of ['class="settings-page-status" id="billing-summary"',
    'class="settings-page-status" id="team-summary"',
    'class="settings-page-status" id="integrations-summary"',
    'class="settings-subhead"><h3>API keys</h3>',
    'class="settings-subhead"><h3>Helpdesk</h3>',
    '<h3 class="settings-subhead">Pending invites</h3>',
    '<h3 class="settings-subhead">Invite a teammate</h3>']) {
    assert.ok(dash.includes(line), line);
  }
  assert.ok(!dash.includes('font-size:22px;margin:34px'),
    'no giant settings subheadings');
  assert.ok(dash.includes('[data-section="billing"] .panel'));
  assert.ok(dash.includes('.account-grid{grid-template-columns:minmax(0,1fr)'));
});
