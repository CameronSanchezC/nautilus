// Mobile drawer completeness (Jan 1 2027 screenshot): Home was
// clipped under the header and Plan/Team hid behind the gear.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const dash = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
  dash.indexOf('</nav>'));

test('drawer sits below header and scrolls itself', () => {
  const tail = dash.slice(dash.indexOf('App shell (Jan 1 2027)'));
  assert.ok(tail.includes(
    '.sidebar{position:fixed;top:73px;height:calc(100dvh - 73px);' +
    'max-height:calc(100dvh - 73px);overflow-y:auto;overflow-x:hidden;' +
    '-webkit-overflow-scrolling:touch;overscroll-behavior:contain;' +
    'touch-action:pan-y;'));
  assert.ok(tail.includes('.sidebar>.side-spacer{flex:1 0 16px;min-height:16px}'),
    'spacer shrinks so short screens scroll instead of clipping');
  assert.ok(dash.includes('if (open) sidebar.scrollTop = 0;'),
    'drawer opens at Home, not mid-scroll');
});

test('drawer lists Home through Settings in order', () => {
  const order = ['data-nav="overview"', 'data-nav="check"',
    'data-nav="history"', 'data-nav="integrations"',
    'data-nav="billing"', 'data-nav="team"', 'data-nav="settings"',
    'class="side-spacer"', 'id="side-company"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(sidebar.indexOf(order[i - 1]) < sidebar.indexOf(order[i]),
      order[i - 1] + ' before ' + order[i]);
  }
  for (const label of ['Home', 'Run a scan', 'History', 'Integrations',
    'Plan &amp; billing', 'Team', 'Settings']) {
    assert.ok(sidebar.includes('>' + label + '</span>'), label);
  }
  // Manage group is phone-only; desktop keeps the clean sidebar.
  assert.ok(dash.includes('.side-mobile-only{display:none}'));
  assert.ok(dash.includes(
    '@media(max-width:900px){.side-item.side-mobile-only{display:flex}' +
    '.side-label.side-mobile-only{display:block}}'));
});

test('Plan and Team open their page, not the settings list', () => {
  assert.ok(dash.includes(
    'settingsPage = name; settingsListView = false;'));
  assert.ok(dash.includes(
    'var navName = (name === "integrations" || name === "billing" || ' +
    'name === "team") ? name'));
});

