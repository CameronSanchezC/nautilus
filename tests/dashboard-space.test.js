// Dashboard space optimization (Dec 31 2026): main uses the window,
// sections fill their row, settings one compact column, sidebar
// sidebar stays clean nav only. Customer dashboard only.
// Run: node --test tests/dashboard-space.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dash = fs.readFileSync(
  path.join(__dirname, '..', 'public/dashboard.html'), 'utf8');
const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
  dash.indexOf('</nav>'));

test('main uses available width to 1440, consistent padding', () => {
  assert.ok(dash.includes('main{max-width:1440px;width:100%;padding:28px 32px 72px}'));
  assert.ok(dash.includes('@media(max-width:900px){'));
  assert.ok(dash.includes('main{padding:22px 18px 64px}'));
  assert.ok(dash.includes('main{padding:20px 14px 56px}'));
});

test('home fills the row: hero, stats, donuts', () => {
  assert.ok(dash.includes('.hero{width:100%}'));
  assert.ok(dash.includes('.hero-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))'));
  assert.ok(dash.includes('.stats{grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}'));
  assert.ok(dash.includes('.grid{grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:16px'));
  // Tablet stats no longer shrink into a centered 660px column.
  assert.ok(dash.includes('.stats{grid-template-columns:minmax(0,1fr) minmax(0,1fr);max-width:none'));
});

test('run a check side by side desktop, stacked mobile', () => {
  assert.ok(dash.includes('.demo-grid{grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:28px}'));
  assert.ok(dash.includes('.demo-grid{grid-template-columns:minmax(0,1fr)}'));
});

test('history toolbar and table full width', () => {
  assert.ok(dash.includes('[data-section="history"] .panel,.history-panel{width:100%;max-width:none}'));
  assert.ok(dash.includes('.history-toolbar{width:100%}'));
  assert.ok(dash.includes('table{width:100%}'));
});

test('settings bar replaces sidebar, content capped 760, no split cards', () => {
  assert.ok(dash.includes('.settings-wrap,.account-wrap{max-width:880px;width:100%}'));
  assert.ok(dash.includes('body.settings-open .sidebar{display:none}'), 'main sidebar hidden in Settings');
  assert.ok(dash.includes('body.settings-open main{display:grid;grid-template-columns:240px minmax(0,1fr)'));
  assert.ok(dash.includes('max-width:760px;width:100%}'));
  assert.ok(dash.includes('class="settings-back" type="button" data-nav="overview" aria-label="Back to dashboard"'));
  assert.ok(!dash.includes('class="settings-list"'));
  assert.ok(dash.includes('.account-grid{grid-template-columns:minmax(0,1fr);gap:14px;align-items:start}'));
  assert.ok(dash.includes('[data-section="billing"] .panel,[data-section="team"] .panel,[data-section="integrations"] .panel{max-width:880px;width:100%}'));
  assert.ok(dash.includes('[data-section="integrations"] .int-list{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;align-items:start}'));
  assert.ok(dash.includes('body.settings-open .settings-nav-list{display:flex;flex-direction:column;gap:2px;border:0;background:transparent}'), 'mobile settings rows match sidebar, no pills or cards');
});

test('no sidebar usage card, popup clean above company row', () => {
  assert.ok(!dash.includes('side-usage'));
  assert.ok(!sidebar.includes('Resets on the 1st'));
  const order = ['class="side-spacer"', 'id="side-company"', 'id="company-menu"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(sidebar.indexOf(order[i - 1]) < sidebar.indexOf(order[i]), order[i]);
  }
  assert.ok(dash.includes('.company-menu{position:fixed;left:12px;right:auto;width:min(260px,calc(100vw - 24px));bottom:64px;z-index:300;'), 'company popup escapes sidebar overflow at 260px');
  // Usage still renders in hero and ring.
  assert.ok(dash.includes('$("hero-remaining").textContent = fmt(u.remaining)'));
  assert.ok(dash.includes('$("usage-note").textContent'));
  // Subtle active highlight stays, no black pill returns.
  assert.ok(dash.includes('.side-item.active{background:#e6eae7'));
});
