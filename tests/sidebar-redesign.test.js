// Shopify-clean sidebar redesign (Dec 31 2026): compact rows,
// search at top wired to History, Connect > Integrations paid only,
// company row anchored at the bottom opening Settings, Night mode and
// Log out inside Settings. Admin matches the compact style and
// keeps Night mode / Party mode / Log out (no admin Settings hub).
// Run: node --test tests/sidebar-redesign.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dash = fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
const sidebar = dash.slice(dash.indexOf('<nav class="sidebar"'),
  dash.indexOf('</nav>'));
const adminSidebar = admin.slice(admin.indexOf('<nav class="sidebar"'),
  admin.indexOf('</nav>'));

test('compact rows, small labels, dark active pill, both sidebars', () => {
  for (const [page, src] of [['dashboard', dash], ['admin', admin]]) {
    assert.ok(src.includes('.sidebar{width:232px;padding:14px 12px 12px;gap:2px}'), page);
    assert.ok(src.includes(
      '.side-item{min-height:38px;padding:7px 10px;gap:10px;' +
      'border-radius:9px;font-size:15px;font-weight:500'), page);
    assert.ok(src.includes('.side-item svg{width:18px;height:18px}'), page);
    assert.ok(src.includes(
      '.side-label{font-size:13px;font-weight:600;letter-spacing:0;' +
      'text-transform:none'), page);
    assert.ok(src.includes('.side-item.active{background:var(--black);color:#fff}'),
      page + ' active row dark in light theme');
    assert.ok(src.includes(
      'html[data-theme="dark"] .side-item.active{background:#fff'), page);
    // Mobile drawer: 44px touch rows, collapse button hidden.
    assert.ok(src.includes('.sidebar .side-item{min-height:44px}'), page);
    // Collapsed rail stays narrow and icon only.
    assert.ok(src.includes('html.sidebar-collapsed .sidebar{width:64px'), page);
    assert.ok(!src.includes('—'), page + ' no em dash');
  }
});

test('search box at top jumps to History with search applied', () => {
  assert.ok(sidebar.includes('class="side-search"'));
  assert.ok(sidebar.includes('id="side-search" type="search"'));
  assert.ok(sidebar.includes('placeholder="Search"'));
  assert.ok(sidebar.includes('id="side-search-btn"'));
  // Collapse icon first, then search, then nav.
  assert.ok(sidebar.indexOf('id="sidebar-collapse"') <
    sidebar.indexOf('id="side-search"'));
  assert.ok(sidebar.indexOf('id="side-search"') <
    sidebar.indexOf('data-nav="overview"'));
  // Wiring: applies to the real history search, opens History, reloads.
  assert.ok(dash.includes('$("history-q").value = $("side-search").value;'));
  assert.ok(dash.includes('showSection("history");'));
  assert.ok(dash.includes('applySideSearch(0)'));
  assert.ok(dash.includes('e.key === "Enter"'));
  assert.ok(dash.includes('(e.metaKey || e.ctrlKey)'));
  // History search and Clear filters keep the sidebar box in sync.
  assert.ok(dash.includes('$("side-search").value = $("history-q").value;'));
  assert.ok(dash.includes('"history-q", "side-search"'));
  // Collapsed rail: icon only, click expands and focuses.
  assert.ok(dash.includes(
    'html.sidebar-collapsed .side-search input,' +
    'html.sidebar-collapsed .side-search kbd{display:none}'));
});

test('nav order and paid-only Connect section', () => {
  const order = ['data-nav="overview"', 'data-nav="check"',
    'data-nav="history"', 'id="nav-history-count"', 'id="admin-nav"',
    'id="side-connect-label"', 'id="side-integrations"',
    'class="side-spacer"', 'id="side-company"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(sidebar.indexOf(order[i - 1]) < sidebar.indexOf(order[i]),
      order[i - 1] + ' before ' + order[i]);
  }
  assert.ok(sidebar.includes('>Connect</div>'));
  assert.ok(sidebar.includes(
    'id="side-connect-label" style="display:none"'),
    'hidden until plan loads');
  assert.ok(sidebar.includes('data-nav="integrations" style="display:none"'),
    'hidden on Free');
  assert.ok(dash.includes('"side-connect-label"'));
  assert.ok(dash.includes('"side-integrations"'));
  // Settings hub keeps its Integrations row too.
  assert.ok(dash.includes('id="settings-integrations-row"'));
  // No fake nav items.
  for (const fake of ['Orders', 'Products', 'Customers', 'Discounts',
    'Analytics', 'Sales channels', 'Apps']) {
    assert.ok(!sidebar.includes('>' + fake + '<'), fake);
  }
});

test('bottom is company row opening Settings; night/logout in Settings', () => {
  assert.ok(sidebar.includes('id="side-company" type="button" data-nav="settings"'));
  assert.ok(!sidebar.includes('<span class="side-text">Settings</span>'));
  assert.ok(sidebar.includes('class="side-company-gear"'));
  assert.ok(!sidebar.includes('id="theme-toggle"'));
  assert.ok(!sidebar.includes('id="logout"'));
  assert.ok(!sidebar.slice(sidebar.indexOf('id="side-company"'))
    .includes('side-item"'), 'company row last');
  const hub = dash.slice(dash.indexOf('data-section="settings"'),
    dash.indexOf('data-section="billing"'));
  assert.ok(hub.includes(
    'class="settings-row theme-toggle" id="theme-toggle"'));
  assert.ok(hub.includes('<strong>Night mode</strong>'));
  assert.ok(hub.includes('id="theme-state">Off</span>'));
  assert.ok(hub.includes('class="settings-row" id="logout"'));
  assert.ok(hub.includes('<strong>Log out</strong>'));
  assert.ok(hub.indexOf('id="settings-integrations-row"') <
    hub.indexOf('id="theme-toggle"'));
  assert.ok(hub.indexOf('id="theme-toggle"') < hub.indexOf('id="logout"'),
    'log out last row in Settings');
  // Same ids, so the existing theme and logout handlers still bind.
  assert.ok(dash.includes('document.getElementById("theme-toggle")'));
  assert.ok(dash.includes('$("logout").addEventListener("click"'));
});

test('admin sidebar compact, bottom controls kept accessible', () => {
  assert.ok(adminSidebar.includes('class="side-spacer"'),
    'bottom group anchored');
  const order = ['class="side-spacer"', 'id="theme-toggle"',
    'id="party-toggle"', 'id="logout"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(adminSidebar.indexOf(order[i - 1]) <
      adminSidebar.indexOf(order[i]), order[i]);
  }
  assert.ok(!adminSidebar.slice(adminSidebar.indexOf('id="logout"'))
    .includes('side-item"'), 'log out last in admin');
});

test('sidebar hugs left edge of window, no centered gutter', () => {
  for (const [page, src] of [['dashboard', dash], ['admin', admin]]) {
    assert.ok(!src.includes('max-width:1360px'), page + ' no centered wrapper');
    assert.ok(src.includes(
      '.layout{display:flex;align-items:flex-start;width:100%;' +
      'max-width:none;margin:0}'), page + ' layout full width left');
    assert.ok(src.includes(
      '.header-in{max-width:none;margin:0;padding:0 22px;'),
      page + ' logo same left edge as sidebar items');
    assert.ok(src.includes('main{flex:1;min-width:0;max-width:1120px;margin:0'),
      page + ' main starts right after sidebar, not centered');
    assert.ok(src.includes('.sidebar{width:232px;padding:14px 12px 12px'),
      page + ' 232px sidebar, 12px padding');
    assert.ok(src.includes('html.sidebar-collapsed .sidebar{width:64px;padding-left:10px'),
      page + ' collapsed rail left aligned');
    assert.ok(src.includes('.sidebar{width:min(280px,86vw);padding:16px 12px 14px}'),
      page + ' mobile drawer left aligned');
  }
});
