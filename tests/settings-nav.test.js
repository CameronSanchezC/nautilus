// Dashboard Settings consolidation: one Settings sidebar item,
// hub rows into the existing sections, old hashes keep working, and
// plan/permission visibility is unchanged.
// Run: node --test tests/settings-nav.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dash = fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');

test('one Settings nav item replaces Billing, Account, Team, Integrations', () => {
  const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
    dash.indexOf('</nav>'));
  assert.ok(sidebar.includes('aria-label="Settings"'));
  assert.ok(sidebar.includes('data-nav="settings"'));
  assert.ok(sidebar.includes('<span class="side-text">Settings</span>'));
  for (const label of ['Billing', 'Account', 'Team', 'Integrations']) {
    assert.ok(!sidebar.includes('aria-label="' + label + '"'),
      label + ' no longer a sidebar item');
  }
  // Overview, check, history, night mode, logout stay put.
  for (const nav of ['overview', 'check', 'history']) {
    assert.ok(sidebar.includes('data-nav="' + nav + '"'), nav);
  }
  assert.ok(sidebar.includes('id="theme-toggle"'), 'night mode stays');
  assert.ok(sidebar.includes('id="logout"'), 'logout stays last');
  assert.ok(sidebar.includes('id="sidebar-collapse"'),
    'collapsible sidebar stays');
});

test('settings hub rows reach every existing feature', () => {
  assert.ok(dash.includes('data-section="settings"'));
  for (const [nav, scroll] of [
    ['account', 'profile-card'],
    ['account', 'two-factor-card'],
    ['account', 'notifications-card'],
    ['account', 'reply-settings-card'],
    ['billing', null],
    ['team', null],
    ['integrations', null],
  ]) {
    const needle = 'data-nav="' + nav + '"' +
      (scroll ? ' data-scroll="' + scroll + '"' : '');
    assert.ok(dash.includes(needle), needle);
    if (scroll) assert.ok(dash.includes('id="' + scroll + '"'), scroll);
  }
  for (const label of ['Profile', 'Security', 'Notifications',
    'Reply drafts', 'Billing', 'Team', 'Integrations']) {
    assert.ok(dash.includes('<strong>' + label + '</strong>'), label);
  }
  // Sub-sections link back to the hub.
  assert.strictEqual(
    (dash.match(/settings-back" type="button" data-nav="settings"/g) || [])
      .length, 4);
});

test('old hashes work and Settings lights for sub-sections', () => {
  assert.ok(dash.includes(
    '"settings", "integrations", "billing", "team", "account"'),
    '#account and friends still route');
  assert.ok(dash.includes('var SETTINGS_SECTIONS'));
  assert.ok(dash.includes(
    'SETTINGS_SECTIONS.indexOf(name) !== -1 ? "settings" : name'));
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
