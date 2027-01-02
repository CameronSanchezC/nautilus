// Mobile dashboard regression (Dec 31 2026 iPhone screenshot).
// Root cause was an unconditional `.sidebar{position:sticky}` added for
// the company popup: it overrode the mobile fixed drawer, kept the
// sidebar in the flex row, and squeezed main into a narrow column.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dash = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');

test('no unconditional sidebar position override after the mobile drawer', () => {
  assert.ok(!dash.includes('\n.sidebar{position:sticky}\n'));
  assert.ok(dash.includes('do not redeclare position here'));
});

test('final mobile block: single column, drawer overlay, main full width', () => {
  const tail = dash.slice(dash.indexOf('mobile dashboard fix (Dec 31 2026)'));
  assert.ok(tail.includes('@media(max-width:900px){'));
  assert.ok(tail.includes('.layout{display:block;width:100%;max-width:100%}'));
  assert.ok(tail.includes(
    '.sidebar{position:fixed;top:0;left:0;height:100dvh;width:min(280px,86vw);z-index:95;transform:translateX(-105%)}'));
  assert.ok(tail.includes('.sidebar.open{transform:none}'));
  assert.ok(tail.includes('main{width:100%;max-width:none;min-width:0;padding:22px 16px 64px}'));
  assert.ok(tail.includes('html,body{overflow-x:hidden;max-width:100%}'));
  assert.ok(tail.includes('.grid,.demo-grid,.account-grid{grid-template-columns:minmax(0,1fr)}'));
  assert.ok(tail.includes('.table-wrap{max-width:100%;overflow-x:auto'));
  // Settings bar becomes a top strip, content below, still one column.
  assert.ok(tail.includes('body.settings-open main{display:block;width:100%;max-width:none;padding:0;min-height:0}'));
  assert.ok(tail.includes('body.settings-open .settings-nav{position:static;height:auto;width:100%}'));
});

test('phone hero and stats fit 390, 375, and 320 without overlap', () => {
  const tail = dash.slice(dash.indexOf('mobile dashboard fix (Dec 31 2026)'));
  assert.ok(tail.includes('@media(max-width:640px){'));
  assert.ok(tail.includes('.hero h1{font-size:clamp(30px,9vw,38px);line-height:1.08}'));
  assert.ok(tail.includes('.hero-stats{grid-template-columns:repeat(3,minmax(0,1fr));gap:10px'));
  assert.ok(tail.includes('.hero-stat{min-width:0}'));
  assert.ok(tail.includes('.hero-stat .l{font-size:9px;letter-spacing:.1em'));
  assert.ok(tail.includes('.stats{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px}'));
  // Stat cards are not forced square on phones, so text cannot crop.
  assert.ok(tail.includes('.stat{aspect-ratio:auto;min-height:148px;min-width:0;padding:14px}'));
  assert.ok(tail.includes('@media(max-width:380px){'));
  assert.ok(tail.includes('.hero-stat .n{font-size:21px}'));
});

// Mobile Settings (Dec 31 2026 iPhone screenshot): pills cut off on
// the right, huge Profile heading, tall stacked rows, email wrapping
// mid-word. Final block wraps every pill into view, shrinks the
// heading, and puts label left / value right on one line.
test('mobile settings list matches the main sidebar, no pills or strip', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings list (Dec 31 2026)'));
  assert.ok(tail.includes('@media(max-width:900px){'));
  // List view hides content; detail view hides the list.
  assert.ok(tail.includes('body.settings-open.settings-list-view main>.section.active{display:none}'));
  assert.ok(tail.includes('body.settings-open.settings-detail-view .settings-nav{display:none}'));
  // Same background and padding as the mobile sidebar drawer.
  assert.ok(tail.includes(
    'body.settings-open .settings-nav{display:flex;flex-direction:column;gap:2px;width:100%;padding:16px 12px 14px;background:var(--bg);border:0;border-radius:0;box-shadow:none}'));
  assert.ok(!tail.includes('#ece9e2'), 'no beige strip on mobile');
  assert.ok(!tail.includes('border-bottom:1px solid var(--line)}'),
    'no card or ruled list on mobile');
  // Title matches the sidebar Connect label.
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-title{font-size:13px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--muted);padding:16px 10px 5px;margin:0}'));
  // Rows match Home / Run a check / History: 44px, 15px, 9px radius.
  assert.ok(tail.includes('body.settings-open .settings-nav-list{display:flex;flex-direction:column;gap:2px;border:0;background:transparent}'));
  assert.ok(tail.includes(
    'body.settings-open .settings-back,body.settings-open .settings-nav-item,body.settings-open.settings-detail-view .settings-list-back{display:flex;align-items:center;gap:10px;width:100%;min-height:44px;padding:7px 10px;border:0;border-radius:9px;'));
  assert.ok(tail.includes('font-size:15px;font-weight:500;line-height:1.25;color:var(--text-2)'));
  // Subtle active highlight, same as the sidebar; muted chevron.
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-item.active{background:#EFE7D8;color:var(--ink);font-weight:650}'));
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-item.active .settings-nav-icon{color:var(--brown-deep)}'));
  assert.ok(tail.includes(
    'body.settings-open .settings-chev{display:block;flex:none;color:var(--muted);font-size:18px;line-height:1}'));
  assert.ok(tail.includes('.settings-nav-icon,.settings-chev,.settings-list-back{display:none}'),
    'icons, chevrons and list back hidden on desktop');
  // Every settings row, both back rows, carries a sidebar-style icon.
  const nav = dash.slice(dash.indexOf('<aside class="settings-nav"'),
    dash.indexOf('</aside>'));
  assert.strictEqual((nav.match(/class="settings-nav-icon[ "]/g) || []).length, 8,
    'back row plus seven settings items have icons');
  for (const label of ['Profile', 'Security', 'Notifications',
    'Reply drafts', 'Billing', 'Team', 'Integrations']) {
    assert.ok(nav.includes(
      'aria-hidden="true"><') && nav.includes(
      `<span class="settings-nav-text">${label}</span>`), label);
  }
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-icon{display:block;width:18px;height:18px;flex:none}'));
  // Back to list on detail pages, same row style.
  assert.ok(dash.includes('id="settings-list-back" aria-label="Back to Settings" title="Back to Settings"'));
  assert.ok(!dash.includes('<span class="settings-nav-text">Settings</span></button>'), 'arrow only, no visible text');
  assert.ok(tail.includes('body.settings-open .settings-back,body.settings-open.settings-detail-view .settings-list-back{width:44px;min-height:44px;padding:0 0 0 10px;justify-content:flex-start}'), '44px arrow tap targets');
  assert.ok(tail.includes(
    'body.settings-open.settings-detail-view .settings-list-back{margin:12px 12px 0}'));
  // Routing state: Settings opens list, row tap and deep links open detail.
  assert.ok(dash.includes('settingsListView = true; }'));
  assert.ok(dash.includes('if (b.classList.contains("settings-nav-item")) settingsListView = false;'));
  assert.ok(dash.includes('document.body.classList.toggle("settings-list-view", inSettings && settingsListView)'));
  assert.ok(dash.includes('$("settings-list-back").addEventListener'));
  // No pill CSS anywhere in the mobile settings blocks.
  const mobile = dash.slice(dash.indexOf('mobile Settings fix (Dec 31 2026)'));
  assert.ok(!mobile.includes('border-radius:999px;padding:8px 14px'), 'no pills');
  assert.ok(!mobile.includes('flex-wrap:wrap;gap:6px;overflow:visible'), 'no wrapped pills');
});

test('mobile settings heading and profile rows are compact', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings fix (Dec 31 2026)'));
  assert.ok(tail.includes('body.settings-open .section-head h1{font-size:24px;line-height:1.2}'));
  assert.ok(tail.includes('body.settings-open main>.section.active{padding:18px 14px 56px}'));
  // Label left, value right, same line; no tall stacked rows.
  assert.ok(tail.includes(
    'body.settings-open .profile-rows .field{grid-template-columns:92px minmax(0,1fr);align-items:center;gap:12px;padding:10px 0}'));
  assert.ok(tail.includes(
    'body.settings-open .account .field .profile-value{font-size:15px;padding:0;text-align:right;min-width:0;overflow-wrap:anywhere}'));
  // Email row stacks full width (Dec 31 2026 screenshot: break-all in a
  // squeezed flex column rendered the address one letter per line).
  assert.ok(tail.includes(
    'body.settings-open .profile-static{grid-template-columns:minmax(0,1fr);gap:4px;padding:10px 0}'));
  assert.ok(tail.includes(
    'body.settings-open .profile-static dd.break-any{display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0;font-size:15px;text-align:left;word-break:normal;overflow-wrap:normal}'));
  assert.ok(tail.includes(
    'body.settings-open .profile-static dd #acc-email{flex:0 1 auto;min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;word-break:normal;overflow-wrap:normal}'));
  assert.ok(tail.includes(
    'body.settings-open .verified-pill{flex:none;margin-left:0;padding:1px 8px;font-size:11px;white-space:nowrap;word-break:normal}'));
  assert.ok(!tail.includes('flex-direction:column;align-items:flex-end'),
    'email value never a squeezed vertical flex column');
  // Compact logo row and card padding.
  assert.ok(tail.includes('body.settings-open .logo-preview{width:48px;height:48px;'));
  assert.ok(tail.includes('body.settings-open .logo-note{display:block;font-size:12.5px;'));
  assert.ok(tail.includes(
    'body.settings-open .account-grid .card,body.settings-open [data-section="billing"] .panel,body.settings-open [data-section="team"] .panel,body.settings-open [data-section="integrations"] .panel{padding:16px 14px;'));
  // Narrow phones keep the same one-line rows.
  assert.ok(tail.includes(
    'body.settings-open .profile-rows .field{grid-template-columns:84px minmax(0,1fr);gap:10px}'));
  assert.ok(tail.includes(
    'body.settings-open .profile-static{grid-template-columns:minmax(0,1fr)}'));
});

test('other mobile settings pages cannot overflow sideways', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings fix (Dec 31 2026)'));
  assert.ok(tail.includes('body.settings-open input,body.settings-open select,body.settings-open textarea{width:100%;max-width:100%;min-width:0;box-sizing:border-box}'));
  assert.ok(tail.includes('body.settings-open .billing-actions .btn{flex:1 1 auto;max-width:100%;'));
  assert.ok(tail.includes('body.settings-open .billing-rows{grid-template-columns:104px minmax(0,1fr);font-size:14px}'));
  assert.ok(tail.includes('body.settings-open .invoice-main{flex:1 1 140px;min-width:0;overflow-wrap:anywhere}'));
  assert.ok(tail.includes('body.settings-open .team-who{flex:1 1 160px;min-width:0;word-break:normal;overflow-wrap:anywhere}'));
  assert.ok(tail.includes('body.settings-open #team-invite-email{flex:1 1 100%!important;min-width:0!important}'));
  assert.ok(tail.includes('body.settings-open [data-section="integrations"] .int-body{padding:0 12px 14px}'));
  assert.ok(tail.includes('body.settings-open #key-name{flex:1 1 100%;min-width:0}'));
  assert.ok(tail.includes('body.settings-open .notify-row{gap:12px;padding:12px 0}'));
});

test('every mobile settings page shares one cohesive pattern', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings cohesion (Dec 31 2026)'));
  // One heading, card, note, label, input, button, and pill scale.
  assert.ok(tail.includes('@media(max-width:900px){'));
  assert.ok(tail.includes(
    'body.settings-open .section-head h1{font-size:24px;font-weight:650;'));
  assert.ok(tail.includes(
    'body.settings-open .account-grid .card,body.settings-open [data-section="billing"] .panel,body.settings-open [data-section="team"] .panel,body.settings-open [data-section="integrations"] .panel{padding:16px 14px;border:1px solid var(--line);border-radius:16px;box-shadow:none}'));
  assert.ok(tail.includes(
    'body.settings-open .settings-subhead,body.settings-open h3.settings-subhead{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:18px 0 8px;font-size:15px;'));
  assert.ok(tail.includes(
    'body.settings-open .note{font-size:13.5px;line-height:1.5;'));
  assert.ok(tail.includes('body.settings-open p.note:empty{display:none}'),
    'empty status notes leave no giant gaps');
  assert.ok(tail.includes(
    'body.settings-open label{font-size:13px;font-weight:600;'));
  assert.ok(tail.includes(
    'body.settings-open input,body.settings-open select,body.settings-open textarea{width:100%;max-width:100%;min-width:0;min-height:44px;padding:10px 12px;'));
  assert.ok(tail.includes('border-radius:12px;'));
  assert.ok(tail.includes(
    'body.settings-open .btn{display:inline-flex;align-items:center;justify-content:center;height:36px;min-height:36px;padding:0 14px;'));
  assert.ok(tail.includes(
    'body.settings-open .status-pill,body.settings-open .verified-pill,body.settings-open .int-status{display:inline-flex;align-items:center;flex:none;height:22px;min-height:22px;padding:0 8px;'));
  // Profile, Security, Notifications, Reply drafts.
  assert.ok(tail.includes(
    'body.settings-open .profile-rows .field{grid-template-columns:92px minmax(0,1fr);align-items:center;gap:12px;padding:11px 0;margin:0}'));
  assert.ok(tail.includes(
    'body.settings-open .profile-static dd #acc-email{flex:0 1 auto;min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'));
  assert.ok(tail.includes('body.settings-open #two-factor-qr{width:min(220px,100%)!important;'));
  assert.ok(tail.includes('body.settings-open .notify-row{gap:14px;padding:11px 0;align-items:center}'));
  assert.ok(tail.includes('body.settings-open .reply-settings .field{margin:12px 0}'));
  // Billing, Team, Integrations rows and controls.
  assert.ok(tail.includes(
    'body.settings-open .billing-rows{grid-template-columns:104px minmax(0,1fr);font-size:14px}'));
  assert.ok(tail.includes('body.settings-open .invoice-row{gap:6px 10px;padding:11px 0;'));
  assert.ok(tail.includes(
    'body.settings-open [data-section="team"] .team-row{gap:8px;padding:11px 0;align-items:center}'));
  assert.ok(tail.includes(
    'body.settings-open .team-controls select,body.settings-open #team-invite-role{flex:1 1 120px;min-width:0;min-height:44px;padding:10px 38px 10px 12px;border-radius:12px;'));
  assert.ok(tail.includes(
    'body.settings-open [data-section="integrations"] .int-item{border:1px solid var(--line);border-radius:16px;box-shadow:none;overflow:hidden}'));
  assert.ok(tail.includes(
    'body.settings-open [data-section="integrations"] .int-head{min-height:64px;padding:12px 14px;gap:12px;align-items:center}'));
  assert.ok(tail.includes(
    'body.settings-open [data-section="integrations"] .int-mark{width:36px;height:36px;border-radius:12px;'));
  assert.ok(tail.includes(
    'body.settings-open [data-section="integrations"] .key-row{gap:6px 10px;padding:11px 0;'));
  assert.ok(tail.includes('body.settings-open .code{padding:12px;border-radius:12px;'));
  // Narrow phones keep the same scale, buttons stack clean.
  assert.ok(tail.includes('@media(max-width:380px){'));
  assert.ok(tail.includes('body.settings-open .billing-actions .btn{flex:1 1 100%}'));
});

// Hamburger in Settings (Dec 31 2026): stay where you are. The
// drawer slides over the current Settings page; closing it returns
// to that same page. Only tapping a nav item leaves.
test('hamburger in Settings overlays the drawer, page stays put', () => {
  const handler = dash.slice(dash.indexOf('$("nav-toggle").addEventListener'));
  const body = handler.slice(0, handler.indexOf('window.addEventListener("resize"'));
  // Plain toggle everywhere: no exit to Home, no section change.
  assert.ok(body.includes('setSidebar(!sidebar.classList.contains("open"))'));
  assert.ok(!body.includes('showSection'), 'hamburger never changes section');
  assert.ok(!body.includes('settings-open'), 'no Settings special case');
  // Desktop still hides the sidebar in Settings; mobile keeps it as
  // the off-canvas drawer so .open can slide over the page.
  assert.ok(dash.includes('body.settings-open .sidebar{display:none}'));
  const tail = dash.slice(dash.indexOf('Hamburger in mobile Settings'));
  assert.ok(tail.includes('@media(max-width:900px){'));
  assert.ok(tail.includes('body.settings-open .sidebar{display:flex}'));
  assert.ok(tail.includes(
    'body.settings-open .sidebar.open{transform:none;z-index:95}'));
  // Drawer below the header, header above the scrim while open, so
  // the hamburger itself stays tappable to close.
  assert.ok(tail.includes(
    '.sidebar{top:73px;left:0;margin:0;border-radius:0;height:calc(100dvh - 73px);'));
  assert.ok(tail.includes('body:has(.sidebar.open) header{z-index:96}'));
  // aria-expanded and label stay in sync on open and close.
  assert.ok(dash.includes('function setSidebar(open){'));
  assert.ok(dash.includes(
    '$("nav-toggle").setAttribute("aria-expanded", open ? "true" : "false")'));
  assert.ok(dash.includes('open ? "Close navigation" : "Open navigation"'));
  assert.ok(dash.includes('function closeSidebar(){ setSidebar(false); }'));
  // Scrim, Escape, nav clicks (via showSection), and resize to
  // desktop all close it; nav clicks are what leave Settings.
  assert.ok(dash.includes(
    '$("drawer-scrim").addEventListener("click", function(){ closeDrawer(); closeSidebar(); })'));
  assert.ok(dash.includes('if (e.key === "Escape") { closeDrawer(); closeSidebar(); }'));
  assert.ok(dash.includes('if (window.innerWidth > 900) closeSidebar()'));
  assert.ok(dash.includes(
    'closeSidebar();\n    var mainEl=document.querySelector("main");' +
    'if(mainEl)mainEl.scrollTop=0;'),
    'showSection closes the drawer when a nav item is tapped');
});

// Pill/button ratio + email truncation (Dec 31 2026 Profile
// screenshot): Edit profile / Replace / Remove and the Verified pill
// were tall and chunky vs their text, and the email truncated to
// "camerons..." because the row sat in the dl grid's auto column.
test('mobile settings buttons and pills are slim, email full width', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings cohesion (Dec 31 2026)'));
  // Every settings button: 36px tall, 0/14px padding, 14px text.
  assert.ok(tail.includes(
    'body.settings-open .btn{display:inline-flex;align-items:center;justify-content:center;height:36px;min-height:36px;padding:0 14px;border-radius:999px;font-size:14px;'));
  assert.ok(tail.includes(
    'body.settings-open .billing-actions .btn{flex:1 1 auto;max-width:100%;height:36px;min-height:36px;padding:0 14px;font-size:14px}'));
  assert.ok(tail.includes(
    'body.settings-open .profile-head .btn,body.settings-open .logo-actions .btn{flex:none;height:36px;min-height:36px;padding:0 14px;font-size:14px}'));
  // Every status pill: 22px tall, 0/8px padding, 12px text.
  assert.ok(tail.includes(
    'body.settings-open .status-pill,body.settings-open .verified-pill,body.settings-open .int-status{display:inline-flex;align-items:center;flex:none;height:22px;min-height:22px;padding:0 8px;border-radius:999px;font-size:12px;'));
  // Desktop status pills share the slim ratio.
  assert.ok(dash.includes(
    '.verified-pill{display:inline-flex;align-items:center;height:22px;margin-left:10px;border-radius:999px;padding:0 8px;'));
  assert.ok(dash.includes(
    '.status-pill{display:inline-flex;align-items:center;flex:none;height:22px;border-radius:999px;padding:0 8px;'));
  // Email row spans the full dl width on desktop and mobile, so the
  // address shows in full; ellipsis only if it alone overflows.
  assert.ok(dash.includes(
    '.profile-static{display:grid;grid-column:1/-1;width:100%;box-sizing:border-box;'));
  assert.ok(dash.includes(
    '.profile-static dd{font-weight:600;color:var(--ink);width:100%;min-width:0;'));
  assert.ok(tail.includes(
    'body.settings-open .profile-static dd.break-any{display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;gap:6px 8px;width:100%;min-width:0;font-size:15px;'));
});

// Seamless mobile header/drawer + full-bleed Settings (Dec 31 2026
// screenshots): grey scrim framed the header, drawer offset below it,
// and Settings sat in an inset bordered rounded card.
test('mobile header and drawer are seamless, settings full bleed', () => {
  const admin = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  for (const html of [dash, admin]) {
    const tail = html.slice(html.lastIndexOf('Seamless'));
    assert.ok(tail.includes(
      'header{width:100%;margin:0;border-radius:0;background:var(--bg);box-shadow:none;border-bottom:1px solid var(--line);z-index:96}'));
    assert.ok(tail.includes('.header-in{width:100%;max-width:none;margin:0}'));
    assert.ok(tail.includes(
      '.sidebar{top:73px;left:0;margin:0;border-radius:0;height:calc(100dvh - 73px);'));
    assert.ok(tail.includes('.drawer-scrim{top:73px;left:0;right:0;bottom:0}'));
    assert.ok(tail.includes(
      '.drawer{top:73px;height:calc(100dvh - 73px);border-radius:0}'));
    assert.ok(tail.includes('body:has(.sidebar.open) header{z-index:96}'));
    assert.ok(tail.includes(
      '.layout,main{width:100%;max-width:none;margin:0;border:0;border-radius:0;background:transparent}'));
  }
  const tail = dash.slice(dash.indexOf('Hamburger in mobile Settings'));
  assert.ok(tail.includes(
    'body.settings-open main,body.settings-open .settings-nav,body.settings-open main>.section.active{width:100%;max-width:none;margin:0;border:0;border-radius:0;background:var(--bg)}'));
  assert.ok(tail.includes(
    'body.settings-open.settings-list-view .settings-nav{min-height:calc(100dvh - 73px)}'));
  assert.ok(tail.includes(
    'body.settings-open.settings-detail-view main>.section.active{min-height:calc(100dvh - 73px)}'));
  assert.ok(tail.includes(
    'main>.section.active{margin:0;border:0;border-radius:0;background:transparent}'));
});

// No outer frame on mobile (Dec 31 2026 12:33 screenshot): whole page
// sat inside a rounded border inset from the screen edges. Root
// cause: html had no background and .layout/main were transparent,
// so the browser canvas showed around the --bg body. The final
// block in each stylesheet must make every shell layer flush and
// the same color, with padding inside the active section only.
test('mobile has no outer frame: flush shells, one background', () => {
  const admin = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  for (const html of [dash, admin]) {
    const style = html.slice(0, html.indexOf('</style>'));
    const tail = style.slice(style.indexOf('no outer frame on mobile'));
    assert.ok(tail.length > 0);
    // It is the last block in the stylesheet, so it wins the cascade:
    // nothing but the settings addendum may follow it.
    assert.ok(style.trimEnd().endsWith('}'));
    assert.ok(tail.includes('html{background:var(--bg)}'));
    assert.ok(tail.includes(
      'html,body{width:100%;max-width:100%;margin:0;padding:0;border:0;border-radius:0;box-shadow:none;outline:0;background:var(--bg)}'));
    assert.ok(tail.includes(
      'header{width:100%;max-width:none;margin:0;padding:0;border:0;border-bottom:1px solid var(--line);border-radius:0;box-shadow:none;outline:0;background:var(--bg)}'));
    assert.ok(tail.includes(
      '.layout{width:100%;max-width:none;margin:0;padding:0;border:0;border-radius:0;box-shadow:none;outline:0;background:var(--bg)}'));
    assert.ok(tail.includes(
      'main{width:100%;max-width:none;margin:0;padding:0;border:0;border-radius:0;box-shadow:none;outline:0;background:var(--bg)}'));
    assert.ok(tail.includes(
      'main>.section.active{margin:0;border:0;border-radius:0;box-shadow:none;outline:0;background:var(--bg);padding:22px 16px 64px}'));
    // No transparent shell layer left in the final block (the warm
    // button system's outline/ghost buttons may be transparent).
    assert.ok(!tail.includes(
      'main>.section.active{margin:0;border:0;border-radius:0;background:transparent}'));
  }
  const tail = dash.slice(dash.indexOf('no outer frame on mobile'));
  assert.ok(tail.includes(
    'body.settings-open main{margin:0;padding:0;border:0;border-radius:0;box-shadow:none;background:var(--bg)}'));
  assert.ok(tail.includes(
    'body.settings-open .settings-nav{margin:0;border:0;border-radius:0;box-shadow:none;background:var(--bg)}'));
  assert.ok(tail.includes(
    'body.settings-open.settings-detail-view main>.section.active{padding:14px 14px 56px;background:var(--bg)}'));
});

// Closed drawers paint nothing (Dec 31 2026): the off-canvas sidebar
// and detail drawer shadow leaked past the screen edge as a grey
// frame. Shadow/visibility only while open, scrim hidden closed.
test('closed sidebar and drawer cast no shadow at screen edges', () => {
  const admin = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  for (const html of [dash, admin]) {
    const style = html.slice(0, html.indexOf('</style>'));
    const tail = style.slice(style.indexOf('Closed drawers paint nothing'));
    assert.ok(tail.length > 0, 'closed-drawer block is last');
    assert.ok(tail.includes('.drawer{box-shadow:none;visibility:hidden;'));
    assert.ok(tail.includes(
      '.drawer.open{box-shadow:-24px 0 60px rgba(22,22,22,.22);visibility:visible;'));
    assert.ok(tail.includes('.drawer-scrim{visibility:hidden}'));
    assert.ok(tail.includes('.drawer-scrim.open{visibility:visible}'));
    assert.ok(tail.includes(' .sidebar{box-shadow:none;visibility:hidden;'));
    assert.ok(tail.includes(
      ' .sidebar.open{box-shadow:24px 0 60px rgba(22,22,22,.22);visibility:visible;'));
    // Scrim closed state stays inert in the base rule.
    assert.ok(html.includes(
      '.drawer-scrim{position:fixed;inset:0;background:rgba(22,22,22,.42);opacity:0;pointer-events:none;'));
    // No body gradient: one flat background.
    assert.ok(!/body\{[^}]*gradient/.test(html));
  }
});

// Settings frame (Dec 31 2026, measured headless at 390px): the body
// state class was "settings-list", which collided with the dead hub
// card class .settings-list (white card, border, radius, padding).
// Body computed display:grid, white bg, header x=15 w=360: the inset
// rounded frame. State classes renamed, dead card rules deleted.
test('settings body state class cannot collide with a card class', () => {
  assert.ok(!dash.includes('.settings-list{'), 'dead hub card rules gone');
  assert.ok(!dash.includes('classList.toggle("settings-list",'));
  assert.ok(!dash.includes('classList.add("settings-list")'));
  assert.ok(dash.includes(
    'document.body.classList.toggle("settings-list-view", inSettings && settingsListView)'));
  assert.ok(dash.includes(
    'document.body.classList.toggle("settings-detail-view", inSettings && !settingsListView)'));
  // Mobile Settings list replicates the main sidebar drawer shell,
  // in-flow and full width: flex column, 2px gap, same padding/bg.
  assert.ok(dash.includes(
    'body.settings-open .settings-nav{display:flex;flex-direction:column;gap:2px;width:100%;padding:16px 12px 14px;background:var(--bg);border:0;border-radius:0;box-shadow:none}'));
  assert.ok(dash.includes(
    'body.settings-open .settings-nav-list{display:flex;flex-direction:column;gap:2px;border:0;background:transparent}'));
});
