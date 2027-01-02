// iPad company bar (Jan 1 2027): scrolling on iPad hid the
// sidebar bottom company/settings row. Above 900px the sidebar
// height used 100vh, the large Safari viewport under the
// collapsing toolbar, so the row sat below the visible area.
// Run: node --test tests/ipad-sidebar-company-bar.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

for (const page of ['dashboard.html', 'admin.html']) {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'public', page), 'utf8');

  test(page + ': tablet/desktop sidebar tracks dynamic viewport', () => {
    assert.ok(html.includes(
      '@media(min-width:901px){\n .sidebar{height:calc(100dvh - 72px)}'),
      'sidebar height uses 100dvh, not 100vh, above 900px');
    assert.ok(html.includes(
      'body.settings-open .settings-nav{height:calc(100dvh - 72px)}'),
      'settings bar height uses 100dvh too');
    // The dvh override must come after the 100vh rule to win.
    assert.ok(html.lastIndexOf('height:calc(100dvh - 72px)') >
      html.lastIndexOf('.sidebar{top:72px;height:calc(100vh - 72px)}'),
      'dvh override is later in the cascade');
  });

  test(page + ': company row sticks to sidebar bottom', () => {
    assert.ok(html.includes(
      '.side-company-row{position:sticky;bottom:0;z-index:5;' +
      'background:var(--bg);box-shadow:0 14px 0 var(--bg)}'),
      'company row pinned inside the scrolling sidebar');
    assert.ok(html.includes('overflow-y:auto'),
      'sidebar is the scroll container the row sticks within');
  });
}

for (const page of ['dashboard.html', 'admin.html']) {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'public', page), 'utf8');

  test(page + ': app shell, only main scrolls', () => {
    assert.ok(html.includes('html,body{height:100dvh;overflow:hidden}'),
      'body locked to dynamic viewport, page cannot scroll');
    assert.ok(html.includes(
      '.sidebar{position:relative;top:auto;height:100%;' +
      'max-height:none;overflow-y:auto;overscroll-behavior:contain}'),
      'sidebar pinned full height, own scroll only');
    assert.ok(html.includes(
      'main{height:100%;min-height:0;overflow-y:auto;'),
      'main is the scroll container');
    assert.ok(html.includes(
      '.sidebar{position:fixed;top:73px;height:calc(100dvh - 73px)') ||
      html.includes('.sidebar{top:73px;height:calc(100dvh - 73px)'),
      'mobile drawer fixed below header, Home not clipped');
    assert.ok(!html.includes('window.scrollTo(0, 0)'),
      'nav reset scrolls main, not the locked page');
    // App shell must be last so it wins over sticky sidebar rules.
    assert.ok(html.indexOf('App shell (Jan 1 2027)') >
      html.indexOf('.side-company-row{position:sticky;bottom:0'),
      'app shell after company-row pin');
  });
}
