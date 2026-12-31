// Collapsible sidebar tests. Run: node --test tests/sidebar-collapse.test.js
// Desktop: Collapse shrinks the dashboard/admin sidebar to an icon rail.
// Mobile keeps the full-label off-canvas drawer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const pages = {};
for (const page of ['dashboard.html', 'admin.html']) {
  pages[page] = fs.readFileSync(
    path.join(__dirname, '..', 'public', page), 'utf8');
}

function sidebarOf(src) {
  return src.split('id="sidebar"')[1].split('</nav>')[0];
}

test('collapse button sits at the top of both sidebars, expanded by default', () => {
  for (const [page, src] of Object.entries(pages)) {
    const sidebar = sidebarOf(src);
    assert.ok(sidebar.includes(
      'class="side-item sidebar-collapse" id="sidebar-collapse"'), page);
    assert.ok(sidebar.includes('aria-label="Collapse sidebar"'), page);
    assert.ok(sidebar.includes('aria-expanded="true"'), page);
    assert.ok(sidebar.includes('aria-controls="sidebar"'), page);
    // First item in the drawer, above the section labels and nav.
    assert.ok(
      sidebar.indexOf('id="sidebar-collapse"') <
        sidebar.indexOf('class="side-label"'), page);
    assert.ok(
      sidebar.indexOf('id="sidebar-collapse"') <
        sidebar.indexOf('data-nav='), page);
    // No data-nav: collapsing never triggers section navigation.
    const btn = sidebar.split('id="sidebar-collapse"')[0].split('<button').pop();
    assert.ok(!btn.includes('data-nav'), page);
  }
});

test('collapse icon sits at the left edge, aligned with nav icons', () => {
  for (const [page, src] of Object.entries(pages)) {
    assert.ok(src.includes(
      '.sidebar-collapse{min-height:32px;justify-content:flex-start;' +
      'padding:4px 10px'), page + ' expanded left');
    assert.ok(src.includes(
      'html.sidebar-collapsed .sidebar-collapse{' +
      'justify-content:flex-start;padding-left:10px'),
      page + ' collapsed left');
    assert.ok(!src.includes(
      '.sidebar-collapse{min-height:32px;justify-content:flex-end'),
      page + ' never right aligned');
  }
});

test('every sidebar item keeps a label, tooltip, and accessible name', () => {
  for (const [page, src] of Object.entries(pages)) {
    const sidebar = sidebarOf(src);
    const items = sidebar.match(/<(?:button|a) [^>]*class="side-item[^>]*>/g) || [];
    assert.ok(items.length > 5, page);
    for (const item of items) {
      assert.ok(item.includes('title="'), page + ': ' + item);
      assert.ok(item.includes('aria-label="'), page + ': ' + item);
    }
    // One wrapped text label per item, except the icon-only collapse
    // button (Cameron: no "Collapse" word, tooltip carries it).
    const labels = sidebar.match(/class="side-text"/g) || [];
    assert.strictEqual(labels.length, items.length - 1, page);
    assert.ok(!sidebar.includes('<span class="side-text">Collapse</span>'), page);
    assert.ok(!sidebar.includes('<span class="side-text">Expand</span>'), page);
    assert.ok(sidebar.includes('title="Collapse sidebar"'), page);
  }
  assert.ok(sidebarOf(pages['dashboard.html']).includes(
    '<span class="side-text">Run a check</span>'));
  assert.ok(sidebarOf(pages['admin.html']).includes(
    '<span class="side-text">Customer feedback</span>'));
  // Party mode lives in the admin company popup now.
  assert.ok(sidebarOf(pages['admin.html']).includes('Party mode<span'));
});

test('collapsed rail is desktop-only and shows icons only', () => {
  for (const [page, src] of Object.entries(pages)) {
    assert.ok(src.includes('@media(min-width:901px){'), page);
    assert.ok(src.includes(
      'html.sidebar-collapsed .sidebar{width:64px'), page);
    assert.ok(src.includes(
      'html.sidebar-collapsed .sidebar .side-item{justify-content:center'), page);
    // Labels, section headings, and On/Off states all hide.
    assert.ok(src.includes(
      'html.sidebar-collapsed .sidebar .side-text,' +
      'html.sidebar-collapsed .sidebar .side-label,' +
      'html.sidebar-collapsed .sidebar .theme-state,' +
      'html.sidebar-collapsed .sidebar .party-state{display:none}'), page);
    // Count badges survive as a small corner pill on the icon.
    assert.ok(src.includes(
      'html.sidebar-collapsed .sidebar .badge{position:absolute;top:4px;right:4px'), page);
    // Chevron flips to point back out when collapsed.
    assert.ok(src.includes(
      'html.sidebar-collapsed .sidebar-collapse svg{transform:rotate(180deg)}'), page);
    // Mobile drawer keeps full labels; no collapse button there.
    assert.ok(src.includes(
      '@media(max-width:900px){.sidebar-collapse{display:none}}'), page);
    assert.ok(src.includes(
      '@media(prefers-reduced-motion:reduce){.sidebar,.sidebar-collapse svg{transition:none}}'), page);
  }
});

test('collapse choice persists, shared by dashboard and admin, no flash', () => {
  for (const [page, src] of Object.entries(pages)) {
    // Applied before paint: the stored-choice script runs in <head>,
    // before the stylesheet.
    const head = src.split('<style>')[0];
    assert.ok(head.includes(
      'localStorage.getItem("nautilus-sidebar-collapsed")==="1"'), page);
    assert.ok(head.includes(
      'document.documentElement.classList.add("sidebar-collapsed")'), page);
    // Toggle flips the class, saves the choice, and resyncs the button.
    assert.ok(src.includes(
      'document.documentElement.classList.toggle("sidebar-collapsed")'), page);
    assert.ok(src.includes(
      'localStorage.setItem("nautilus-sidebar-collapsed",collapsed?"1":"0")'), page);
    assert.ok(src.includes(
      'btn.setAttribute("aria-expanded",collapsed?"false":"true")'), page);
    assert.ok(src.includes(
      'collapsed?"Expand sidebar":"Collapse sidebar"'), page);
    assert.ok(src.includes(
      'btn.title=collapsed?"Expand sidebar":"Collapse sidebar"'), page);
    assert.ok(!src.includes('label.textContent=collapsed'), page);
  }
});

test('drawer controls keep their order and behavior', () => {
  const admin = sidebarOf(pages['admin.html']);
  assert.ok(admin.indexOf('id="theme-toggle"') < admin.indexOf('id="party-toggle"'));
  assert.ok(admin.indexOf('id="party-toggle"') < admin.indexOf('id="logout"'));
  // Dashboard: Night mode and Log out live in the company popup, company
  // row last in the sidebar. Admin has no Settings hub, so its
  // Night mode / Party mode / Log out stay in the sidebar bottom.
  const dashSidebar = sidebarOf(pages['dashboard.html']);
  assert.ok(dashSidebar.includes('id="theme-toggle"'));
  assert.ok(dashSidebar.includes('id="logout"'));
  for (const [page, src] of Object.entries(pages)) {
    const sidebar = sidebarOf(src);
    // No sidebar footer tagline under Log out.
    assert.ok(!src.includes('side-foot'), page);
    assert.ok(!sidebar.includes('Nautilus for customer teams'), page);
    assert.ok(!sidebar.includes('Only your email gets in here'), page);
    assert.ok(!src.includes('\u2014'), page);
  }
});
