// Shopify-clean sidebar redesign (Dec 31 2026): compact rows,
// no sidebar search (History search remains), Connect > Integrations paid only,
// company row anchored at the bottom opening Settings, Night mode and
// Log out inside Settings. Admin mirrors the same shell: company
// row bottom, popup with Party/Night/Log out, Settings bar/list.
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

test('no sidebar search bar; History search remains', () => {
  assert.ok(!sidebar.includes('side-search'), 'search bar removed');
  assert.ok(!dash.includes('side-search'), 'no wiring left behind');
  assert.ok(!dash.includes('applySideSearch'), 'no Cmd+K search jump');
  assert.ok(!dash.includes('(e.metaKey || e.ctrlKey)'), 'Cmd+K removed');
  // Collapse icon first, then nav, left aligned with nav icons.
  assert.ok(sidebar.indexOf('id="sidebar-collapse"') <
    sidebar.indexOf('data-nav="overview"'));
  assert.ok(dash.includes(
    '.sidebar-collapse{min-height:32px;justify-content:flex-start;' +
    'padding:4px 10px'), 'collapse icon at left edge');
  assert.ok(dash.includes(
    'html.sidebar-collapsed .sidebar-collapse{justify-content:flex-start;' +
    'padding-left:10px'), 'collapsed state also left');
  // History keeps its own search.
  assert.ok(dash.includes('id="history-q" type="search"'));
});

test('nav order and paid-only Connect section', () => {
  const order = ['data-nav="overview"', 'data-nav="check"',
    'data-nav="history"', 'id="nav-history-count"',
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

test('bottom is company row opening popup; night/logout popup only', () => {
  assert.ok(sidebar.includes('id="side-company" type="button" aria-haspopup="menu"'));
  assert.ok(sidebar.includes('class="side-item side-mobile-only" type="button" data-nav="settings"'), 'Settings row mobile only');
  assert.ok(sidebar.includes('class="side-company-gear"'));
  assert.ok(sidebar.includes('id="theme-toggle"'));
  assert.ok(sidebar.includes('id="logout"'));
  assert.ok(!sidebar.slice(sidebar.indexOf('id="side-company"'))
    .includes('side-item"'), 'company row last');
  const hub = dash.slice(dash.indexOf('<section class="section" data-section="settings">'),
    dash.indexOf('<section class="section" data-section="billing">'));
  assert.ok(!hub.includes('id="theme-toggle"'), 'no night mode hub row');
  assert.ok(!hub.includes('<strong>Night mode</strong>'));
  assert.ok(!hub.includes('id="logout"'), 'no log out hub row');
  assert.ok(!hub.includes('<strong>Log out</strong>'));
  // Popup carries the ids, so theme and logout handlers still bind.
  assert.ok(sidebar.includes('id="theme-state">Off</span>'));
  assert.ok(dash.includes('document.getElementById("theme-toggle")'));
  assert.ok(dash.includes('$("logout").addEventListener("click"'));
  assert.strictEqual((dash.match(/id="theme-toggle"/g) || []).length, 1);
  assert.strictEqual((dash.match(/id="logout"/g) || []).length, 1);
  // Admin lives in the bottom popup only (Dec 31 2026): no header
  // or sidebar Admin, popup item hidden until isAdmin, /admin kept.
  assert.ok(!dash.includes('id="admin-link"'), 'no header Admin');
  assert.ok(!dash.includes('id="admin-nav"'), 'no sidebar Admin');
  const popup = sidebar.slice(sidebar.indexOf('id="company-menu"'));
  const popupOrder = ['data-nav="settings"', 'data-nav="account"',
    'data-nav="billing"', 'id="admin-menu-item"', 'id="theme-toggle"',
    'id="logout"'];
  for (let i = 1; i < popupOrder.length; i++) {
    assert.ok(popup.indexOf(popupOrder[i - 1]) <
      popup.indexOf(popupOrder[i]), popupOrder[i]);
  }
  assert.ok(popup.includes(
    'href="/admin" id="admin-menu-item" style="display:none"'),
    'Admin popup item hidden by default');
  assert.ok(dash.includes(
    'if (u.isAdmin) { $("admin-menu-item").style.display = ""; }'),
    'Admin popup item shown for site admins only');
});


test('admin sidebar compact, company row bottom, popup controls', () => {
  assert.ok(adminSidebar.includes('class="side-spacer"'),
    'bottom group anchored');
  const order = ['class="side-spacer"', 'id="side-company"',
    'id="company-menu"', 'id="theme-toggle"', 'id="party-toggle"',
    'id="logout"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(adminSidebar.indexOf(order[i - 1]) <
      adminSidebar.indexOf(order[i]), order[i]);
  }
  assert.ok(!adminSidebar.slice(adminSidebar.indexOf('id="side-company"'))
    .includes('side-item"'), 'company row last in admin');
  // Config moved into Settings, not main nav rows.
  for (const gone of ['data-nav="email"', 'data-nav="pricing"',
    'data-nav="notifications"']) {
    assert.ok(!adminSidebar.includes(gone), gone + ' in Settings');
  }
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
    assert.ok(src.includes(page === 'dashboard'
      ? 'main{max-width:1440px;width:100%'
      : 'main{flex:1;min-width:0;max-width:1120px;margin:0'),
      page + ' main starts right after sidebar, not centered');
    assert.ok(src.includes('.sidebar{width:232px;padding:14px 12px 12px'),
      page + ' 232px sidebar, 12px padding');
    assert.ok(src.includes('html.sidebar-collapsed .sidebar{width:64px;padding-left:10px'),
      page + ' collapsed rail left aligned');
    assert.ok(src.includes('.sidebar{width:min(280px,86vw);padding:16px 12px 14px}'),
      page + ' mobile drawer left aligned');
  }
});

test('active nav is subtle highlight, hero has no eyebrow pill', () => {
  for (const [page, src] of [['dashboard', dash], ['admin', admin]]) {
    const i = src.indexOf('Active nav: subtle highlight');
    assert.ok(i > 0, page + ' subtle active rule');
    const block = src.slice(i, i + 600);
    assert.ok(block.includes('background:#EFE7D8'), page + ' pale sand');
    assert.ok(block.includes('font-weight:650'), page + ' bold text');
    assert.ok(block.includes('rgba(255,255,255,.13)'), page + ' dark subtle');
    assert.ok(!block.includes('var(--black)'), page + ' no black pill');
  }
  assert.ok(!dash.includes('class="eyebrow">Home'), 'no hero eyebrow');
  assert.ok(!dash.includes('class="eyebrow">Dashboard'), 'no dashboard pill');
  assert.ok(dash.includes('id="hero-plan-pill"'), 'plan pill kept');
});
