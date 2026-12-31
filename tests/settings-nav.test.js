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
  assert.ok(!sidebar.includes('<span class="side-text">Settings</span>'),
    'settings lives in the company row, no separate row');
  assert.ok(sidebar.includes('class="side-company-gear"'));
  for (const label of ['Billing', 'Account', 'Team']) {
    assert.ok(!sidebar.includes('aria-label="' + label + '"'),
      label + ' no longer a sidebar item');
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
  assert.ok(dash.includes('body.settings-open main{display:grid;grid-template-columns:224px minmax(0,880px)'));
  assert.ok(dash.includes('.settings-nav-item.active{background:#e6eae7'));
  assert.ok(dash.includes('if (name === "settings") { name = "account"; settingsPage = "profile"; }'), 'Settings defaults to Profile');
  assert.ok(dash.includes('@media(max-width:900px){\n body.settings-open main{display:block}'), 'mobile pills on top');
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
    assert.ok(dash.includes('<strong>' + label + '</strong>'), label);
  }
  // No back buttons; the left nav stays visible.
  assert.ok(!dash.includes('settings-back" type="button"'));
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
  assert.ok(dash.includes('name === "integrations" ? "integrations"'));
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


test('settings nav summary, status text, and Home rename', () => {
  assert.ok(dash.includes('aria-label="Home" title="Home"'));
  assert.ok(dash.includes('<span class="side-text">Home</span>'));
  assert.ok(!dash.includes('<span class="side-text">Overview</span>'));
  assert.ok(dash.includes('data-nav="overview"'),
    'internal overview route/hash unchanged');
  for (const id of ['settings-summary-tile', 'settings-summary-company',
    'settings-summary-email', 'settings-summary-plan',
    'settings-profile-status', 'settings-security-status',
    'settings-notifications-status', 'settings-reply-status',
    'settings-billing-status', 'settings-team-status',
    'settings-integrations-status']) {
    assert.ok(dash.includes('id="' + id + '"'), id);
  }
  for (const line of [
    'setSettingsStatus("settings-security-status"',
    'setSettingsStatus("settings-notifications-status"',
    'setSettingsStatus("settings-reply-status"',
    'setSettingsStatus("settings-billing-status"',
    'setSettingsStatus("settings-team-status"',
    'updateIntegrationsStatus()',
    'class="settings-row-status"',
  ]) assert.ok(dash.includes(line), line);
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
    'id="acc-status"', 'Your checks', 'account-integrations-btn']) {
    assert.ok(!account.includes(gone), 'trimmed: ' + gone);
  }
  // Security, Notifications, Reply: one heading, status first/pills.
  for (const line of ['<h2 style="margin:0 0 6px">Security</h2>',
    'id="authenticator-status-pill"', 'id="email-two-factor-status-pill"',
    '<h2 style="margin:0 0 6px">Notifications</h2>',
    '<h2 style="margin:0 0 6px">Reply drafts</h2>']) {
    assert.ok(account.includes(line), line);
  }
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
