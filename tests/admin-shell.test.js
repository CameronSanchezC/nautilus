// Admin shell mirrors customer dashboard (Dec 31 2026): company/logo
// row bottom, gear opens Settings, popup, Settings beige bar desktop
// and drawer-matching list mobile. Mapping: operational sections in
// main nav; Email/Pricing/Notifications in Settings; old hashes work.
// Run: node --test tests/admin-shell.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const admin = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
const sidebar = admin.slice(admin.indexOf('<nav class="sidebar"'),
  admin.indexOf('</nav>'));
const settingsNav = admin.slice(admin.indexOf('<aside class="settings-nav"'),
  admin.indexOf('</aside>'));

// Regression (Dec 31, 2026): the check -> scan rename ate a quote in
// the admin growth chart title (`+  scans, " +`), a syntax error that
// killed the whole admin script and blanked the page. Every inline
// script on every public page must at least parse.
test('every inline script on public pages parses', () => {
  const pub = path.join(__dirname, '..', 'public');
  for (const file of fs.readdirSync(pub).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(pub, file), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1]);
    scripts.forEach((src, i) => {
      assert.doesNotThrow(() => new Function(src),
        file + ' inline script ' + i + ' must parse');
    });
  }
  assert.ok(admin.includes('(d.checks || 0) + " scans, " +'));
});

test('main nav is operational only, Home label, hash unchanged', () => {
  const order = ['data-nav="overview"', 'data-nav="analytics"',
    'data-nav="customers"', 'data-nav="unlocks"', 'data-nav="checks"', 'data-nav="training"',
    'data-nav="customer-feedback"', 'class="side-spacer"',
    'id="side-company"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(sidebar.indexOf(order[i - 1]) < sidebar.indexOf(order[i]),
      order[i]);
  }
  assert.ok(sidebar.includes('<span class="side-text">Home</span>'));
  for (const gone of ['data-nav="email"', 'data-nav="pricing"',
    'data-nav="notifications"', '>Your account<',
    '<span class="side-text">Night mode</span>',
    '<span class="side-text">Party mode</span>',
    '<span class="side-text">Log out</span>']) {
    assert.ok(!sidebar.includes(gone), gone);
  }
  assert.ok(!sidebar.includes('side-search'), 'no sidebar search');
  // Collapse icon first, left aligned, subtle active highlight.
  assert.ok(sidebar.indexOf('id="sidebar-collapse"') <
    sidebar.indexOf('data-nav="overview"'));
  assert.ok(admin.includes('.side-item.active{background:#EFE7D8'));
});

test('company row bottom: logo tile, gear to Settings, popup', () => {
  assert.ok(sidebar.includes('class="side-company-row" id="side-company-row"'));
  assert.ok(sidebar.includes(
    '<span class="company-tile" id="company-tile" aria-hidden="true">N</span>'));
  assert.ok(sidebar.includes('id="side-company-name">Nautilus</span>'));
  assert.ok(sidebar.includes(
    'id="side-company-gear" type="button" aria-label="Settings" title="Settings"'));
  assert.ok(admin.includes(
    '$("side-company-gear").addEventListener("click", function(e){'));
  assert.ok(admin.includes('showSection("settings");'));
  assert.ok(admin.includes('.company-menu{position:fixed;left:12px;right:auto;width:min(260px,calc(100vw - 24px));bottom:64px;z-index:300;'), 'company popup escapes sidebar overflow at 260px');
  const menu = sidebar.slice(sidebar.indexOf('id="company-menu"'));
  for (const item of ['data-nav="settings"', 'href="/dashboard"',
    'href="https://nautiluscx.com/"', 'id="party-toggle"',
    'id="theme-toggle"', 'id="logout"']) {
    assert.ok(menu.includes(item), item);
  }
  assert.ok(menu.indexOf('id="theme-toggle"') <
    menu.indexOf('id="party-toggle"'));
  assert.ok(menu.indexOf('id="party-toggle"') <
    menu.indexOf('id="logout"'), 'log out last');
  // Account logo/name/email fill the row when known.
  assert.ok(admin.includes('applySideCompany(d.user);'));
  assert.ok(admin.includes('u.companyLogoUrl'));
  assert.strictEqual((admin.match(/id="theme-toggle"/g) || []).length, 1);
  assert.strictEqual((admin.match(/id="party-toggle"/g) || []).length, 1);
  assert.strictEqual((admin.match(/id="logout"/g) || []).length, 1);
});

test('Settings bar: back arrow only, Email Pricing Notifications', () => {
  assert.ok(settingsNav.includes(
    'class="settings-back" type="button" data-nav="overview" ' +
    'aria-label="Back to admin" title="Back to admin"'));
  assert.ok(!settingsNav.includes('settings-nav-text">Back'));
  const order = ['data-nav="email"', 'data-nav="pricing"',
    'data-nav="notifications"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(settingsNav.indexOf(order[i - 1]) <
      settingsNav.indexOf(order[i]), order[i]);
  }
  assert.ok(settingsNav.includes('id="nav-email-count"'),
    'email badge moved with its row');
  // Desktop: sidebar hidden, beige bar far left, content right.
  assert.ok(admin.includes('body.settings-open .sidebar{display:none}'));
  assert.ok(admin.includes(
    'body.settings-open main{display:grid;' +
    'grid-template-columns:240px minmax(0,1fr)'));
  assert.ok(admin.includes('background:var(--bg);border-right:1px solid var(--line)'));
  assert.ok(admin.includes('.settings-nav-item.active{background:#e0ddd4'));
  assert.ok(admin.includes('id="settings-list-back"'));
});

test('routing: settings hash, old hashes, list vs detail', () => {
  assert.ok(admin.includes(
    'var SETTINGS_SECTIONS = ["email", "pricing", "notifications"];'));
  assert.ok(admin.includes(
    'if (name === "settings") { name = "email"; settingsListView = true; }'));
  assert.ok(admin.includes(
    'document.body.classList.toggle("settings-open", inSettings);'));
  assert.ok(admin.includes('"settings-list-view"'));
  assert.ok(admin.includes('"settings-detail-view"'));
  assert.ok(!admin.includes('settings-list{'),
    'no dead hub class collision');
  assert.ok(admin.includes(
    'if (b.classList.contains("settings-nav-item")) ' +
    'settingsListView = false;'));
  // Loaders still fire for the moved sections.
  for (const load of ['loadEmail()', 'loadPricing()',
    'loadAdminNotifications()', 'loadTraining()',
    'loadCustomerFeedback()']) {
    assert.ok(admin.includes(load), load);
  }
});

test('mobile: drawer-matching list, overlay hamburger, full-bleed', () => {
  assert.ok(admin.includes('body.settings-open .sidebar{display:flex}'),
    'drawer stays rendered in Settings on mobile');
  assert.ok(admin.includes(
    'body.settings-open.settings-list-view main>.section.active' +
    '{display:none}'));
  assert.ok(admin.includes(
    'body.settings-open .settings-nav{display:flex;' +
    'flex-direction:column;gap:2px;width:100%;' +
    'padding:16px 12px 14px;background:var(--bg)'));
  assert.ok(admin.includes('.settings-chev{display:block'));
  assert.ok(admin.includes(
    'body.settings-open .pill,body.settings-open .status-pill{' +
    'display:inline-flex;align-items:center;flex:none;height:22px'),
    'slim pills in Settings');
  assert.ok(!admin.includes('—'), 'no em dash');
});

test('waitlist hidden in admin UI, backend untouched', () => {
  for (const gone of ['data-nav="waitlist"', 'data-section="waitlist"',
    'id="hero-waitlist"', 'id="nav-waitlist-count"', '"Waitlist"',
    'On waitlist', 't.waitlist', 'funnel.waitlist', 'd.waitlist']) {
    assert.ok(!admin.includes(gone), gone);
  }
  // #waitlist is not a section, so it falls back to Home.
  assert.ok(!admin.includes('"waitlist", "unlocks"'));
  assert.ok(admin.includes(
    'activity = (activity || []).filter(function(e){ ' +
    'return e.type !== "waitlist"; });'));
});

test('no eyebrow pills or duplicate card headings in admin', () => {
  assert.ok(!admin.includes('eyebrow'), 'no eyebrow pills or CSS');
  for (const dup of ['<h2>Customers</h2>', '<h2>Demo emails</h2>',
    '<h2>Recent scans</h2>', '<h2>Email alerts</h2>']) {
    assert.ok(!admin.includes(dup), dup);
  }
  for (const h of ['<h1>Customers</h1>', '<h1>Demo emails</h1>',
    '<h1>Recent scans</h1>', '<h1>Email</h1>', '<h1>Pricing</h1>',
    '<h1>Notifications</h1>']) {
    assert.ok(admin.includes(h), h);
  }
  assert.ok(admin.includes('["Email","Date"]'),
    'demo table is Email/Date only');
});

test('admin cohesion: one heading scale, 16px cards, slim pills', () => {
  assert.ok(!admin.includes('kicker'), 'no kicker pills');
  assert.ok(admin.includes(
    '.section-head h1{font-family:var(--sans);font-size:26px;' +
    'font-weight:650'));
  assert.ok(admin.includes('.panel,.card,.a-card,.health-strip{' +
    'border-radius:16px}'));
  assert.ok(admin.includes('.panel{padding:22px}'));
  assert.ok(admin.includes(
    '.btn{min-height:40px;padding:0 18px;font-size:14.5px'));
  assert.ok(admin.includes(
    '.pill,.health-pill{display:inline-flex;align-items:center;' +
    'flex:none;height:22px'));
  // Functional pills stay: verdict, plan, suspended, health, hero.
  for (const fn of ['pillClass(c.verdict)', 'pill-plan',
    'pill-suspended', 'health-pill', 'hero-checker']) {
    assert.ok(admin.includes(fn), fn);
  }
});

test('company popup solid, --surface defined light and dark', () => {
  const dash = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  for (const page of [admin, dash]) {
    assert.ok(page.includes('--card:#F4EFE6;--surface:#F4EFE6;'));
    assert.ok(page.includes('--card:#2B211A;--surface:#2B211A;'));
    assert.ok(page.includes(
      'z-index:300;background:var(--card);opacity:1;' +
      'backdrop-filter:none;-webkit-backdrop-filter:none;'),
      'popup solid, no transparency');
    assert.ok(!page.includes('background:var(--surface)'),
      'no popup/row on undefined surface');
  }
  assert.ok(!dash.includes('var(--border)'),
    'no undefined border var');
});

test('admin Settings content copies dashboard Settings scale', () => {
  for (const rule of [
    'body.settings-open .section-head{max-width:760px;margin-bottom:14px}',
    'body.settings-open .panel{padding:20px 22px;' +
      'border:1px solid var(--line);border-radius:16px;box-shadow:none',
    'body.settings-open .panel-head h2',
    'font-size:19px;font-weight:650',
    'body.settings-open .profile-rows{border-top:1px solid var(--line)',
    'grid-template-columns:150px minmax(0,1fr);align-items:center;' +
      'gap:16px;padding:12px 0;border-bottom:1px solid var(--line)',
    'body.settings-open .profile-row label{margin:0;font-size:13.5px;' +
      'font-weight:600;color:var(--muted)}',
    'body.settings-open .notify-row{padding:13px 0;gap:14px}',
    'body.settings-open .email-template-btn.active{background:#EFE7D8',
    'body.settings-open .settings-nav-badge{height:22px',
  ]) {
    assert.ok(admin.includes(rule), rule);
  }
  // Mobile detail matches dashboard: 24px heading, 16/14 cards,
  // 36px buttons, 44px inputs, 92px label column.
  for (const rule of [
    'body.settings-open .section-head h1{font-size:24px;font-weight:650',
    'body.settings-open .panel{padding:16px 14px;border-radius:16px}',
    'height:36px;min-height:36px;padding:0 14px;font-size:14px',
    'min-height:44px;padding:10px 12px;font-size:16px',
    'grid-template-columns:92px minmax(0,1fr);gap:12px;padding:11px 0',
  ]) {
    assert.ok(admin.includes(rule), rule);
  }
});
