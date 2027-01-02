// Company row at the dashboard sidebar bottom, Shopify style:
// logo or initials tile plus company name; clicking opens the popup.
// Night mode and Log out live in Settings (Dec 31 2026).
// Run: node --test tests/company-sidebar.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dash = fs.readFileSync(
  path.join(__dirname, '..', 'public/dashboard.html'), 'utf8');
const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
  dash.indexOf('</nav>'));

test('bottom order: company row last, no separate Settings row', () => {
  const order = ['data-nav="history"', 'class="side-spacer"',
    'id="side-company"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(sidebar.indexOf(order[i - 1]) < sidebar.indexOf(order[i]),
      order[i - 1] + ' before ' + order[i]);
  }
  // Spacer pushes the bottom group to the very bottom of the drawer.
  assert.ok(dash.includes('.side-spacer{flex:1 1 auto;min-height:16px'));
  assert.ok(dash.includes('.sidebar>.side-item,.sidebar>.side-label{flex:none}'),
    'items never shrink; spacer absorbs tall-screen space');
  // Company row is the last sidebar item; Night mode and Log out
  // live in the company popup.
  assert.ok(!sidebar.slice(sidebar.indexOf('id="side-company"'))
    .includes('side-item"'), 'company row is the last item');
  assert.ok(sidebar.includes('id="theme-toggle"'));
  assert.ok(sidebar.includes('id="logout"'));
});

test('company row is a tile plus name, hidden until known', () => {
  assert.ok(sidebar.includes('class="side-item side-company"'));
  assert.ok(sidebar.includes('id="side-company"'));
  assert.ok(sidebar.includes('style="display:none"'),
    'no placeholder row before the profile loads');
  assert.ok(sidebar.includes(
    '<span class="company-tile" id="company-tile" aria-hidden="true">'));
  assert.ok(sidebar.includes(
    '<span class="side-text" id="side-company-name">'));
  // Click opens the company popup; a small gear makes that clear.
  assert.ok(sidebar.includes('id="side-company" type="button" aria-haspopup="menu"'));
  assert.ok(sidebar.includes(
    'class="side-item side-mobile-only" type="button" data-nav="settings"'),
    'Settings row is mobile-drawer only, desktop uses the gear');
  // Gear is its own button: straight to Settings, no popup.
  assert.ok(sidebar.includes('id="side-company-gear" type="button" aria-label="Settings" title="Settings"'));
  assert.ok(dash.includes('.side-company-gear{display:flex;align-items:center;justify-content:center;flex:none;width:36px;height:36px'));
  assert.ok(dash.includes('@media(max-width:900px){.side-company-gear{width:44px;height:44px'));
  assert.ok(dash.includes('$("side-company-gear").addEventListener("click", function(e){'));
  assert.ok(dash.includes('e.stopPropagation();'));
  assert.ok(dash.includes('showSection("settings");'));
  assert.ok(dash.includes('class="side-company-row" id="side-company-row"'), 'separate buttons, no nesting');
  assert.ok(dash.includes('id="profile-card"'));
  // Tile styling: clean rounded square, name truncates, never wraps.
  assert.ok(dash.includes('.company-tile{width:28px;height:28px'));
  assert.ok(dash.includes('border-radius:8px'));
  assert.ok(dash.includes(
    '.side-company .side-text{min-width:0;overflow:hidden;' +
    'text-overflow:ellipsis;white-space:nowrap}'));
});

test('label is company, then name, then email, never a placeholder', () => {
  assert.ok(dash.includes(
    'var label = (u.company || "").trim() || (u.name || "").trim() ||'));
  assert.ok(dash.includes('(u.email || "").trim();'));
  assert.ok(dash.includes(
    'if (!label) { row.style.display = "none"; return; }'));
  assert.ok(dash.includes('applySideCompany(u);'),
    'profile load and save both refresh the row');
  // Tooltip and accessible name carry the real label, which is also
  // what the collapsed icon rail shows on hover.
  assert.ok(dash.includes('$("side-company").title = label;'));
  assert.ok(dash.includes(
    '$("side-company").setAttribute("aria-label", label + ", company menu");'));
});

test('initials: one word takes three letters, many take word initials', () => {
  // Extract and run the real helper from the page.
  const src = dash.slice(dash.indexOf('function companyInitials'),
    dash.indexOf('function applySideCompany'));
  const companyInitials = new Function(src + '; return companyInitials;')();
  assert.strictEqual(companyInitials('GHOST'), 'GHO');
  assert.strictEqual(companyInitials('Ghost Lifestyle'), 'GL');
  assert.strictEqual(companyInitials('Acme Corp Inc'), 'ACI');
  assert.strictEqual(companyInitials('TT'), 'TT');
  assert.strictEqual(companyInitials('  nautilus  '), 'NAU');
  assert.strictEqual(companyInitials('cameron@example.com'), 'CAM');
});

test('hero company pill removed, collapsed rail keeps tile only', () => {
  assert.ok(!dash.includes('hero-company'), 'hero pill gone');
  // Company name uses .side-text, which the collapsed rail hides,
  // leaving the tile centered with the title tooltip.
  assert.ok(dash.includes(
    'html.sidebar-collapsed .sidebar .side-text,'));
  assert.ok(dash.includes(
    'html.sidebar-collapsed .sidebar .side-item{justify-content:center'));
  assert.ok(dash.includes(
    'html.sidebar-collapsed .side-company-gear{display:none}'),
    'collapsed rail is tile only, click still opens the popup');
  assert.ok(!dash.includes('—'), 'no em dash');
});
