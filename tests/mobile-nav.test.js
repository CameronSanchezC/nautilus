// Mobile nav tests. Run: node --test tests/mobile-nav.test.js
// Landing must show a visible header + hamburger menu on mobile.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('mobile header has wordmark and accessible hamburger', () => {
  assert.ok(html.includes('<span class="brand-name">Nautilus</span>'));
  assert.ok(html.includes('id="menu-toggle"'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('aria-controls="mobile-menu"'));
  assert.ok(html.includes('aria-label="Open menu"'));
});

test('mobile menu links: how, pricing, faq, log in, start free CTA', () => {
  const menu = html.split('id="mobile-menu"')[1].split('</nav>')[0];
  assert.ok(menu.includes('<a href="#how">How it works</a>'));
  assert.ok(menu.includes('<a href="#pricing">Pricing</a>'));
  assert.ok(menu.includes('<a href="#faq">FAQ</a>'));
  assert.ok(menu.includes('id="mobile-auth-link" href="/login">Log in</a>'));
  assert.ok(menu.includes('mobile-signup" id="mobile-signup" href="/signup">Start free</a>'));
});

test('light header over organic hero, blur and shadow past it', () => {
  // No announcement bar (removed Jan 1 2027); light blurred header only.
  assert.ok(!html.includes('class="announce"'));
  assert.ok(html.includes('name="theme-color" content="#FFFFFF"'));
  assert.ok(html.includes('header{color:var(--ink);background:rgba(255,255,255,.88);backdrop-filter:blur(14px)'));
  assert.ok(html.includes('header.scrolled,header.menu-open{background:rgba(255,255,255,.96)'));
  // Scrolled state flips only once the hero has passed under the header.
  assert.ok(html.includes('hero.offsetTop + hero.offsetHeight - header.offsetHeight'));
  assert.ok(html.includes('header.classList.toggle("scrolled", pastHero)'));
});

test('mobile CSS: light header, toggle shown, desktop cta hidden', () => {
  const mobile = html.split('@media(max-width:900px){')[2];
  // Light-header overrides live in the preview 12 block later in the cascade.
  assert.ok(html.includes('header{background:rgba(255,255,255,.94);box-shadow:none}'));
  assert.ok(html.includes('header.scrolled,header.menu-open{background:rgba(255,255,255,.97)}'));
  assert.ok(mobile.includes('.menu-toggle{display:inline-flex;margin-left:0;flex:none}'));
  assert.ok(mobile.includes('.header-cta{display:none}'));
  assert.ok(mobile.includes('header.menu-open .mobile-menu{position:relative;display:block'));
  // Desktop keeps the toggle and menu hidden.
  assert.ok(html.includes('.menu-toggle{display:none'));
  assert.ok(html.includes('.mobile-menu{display:none}'));
});

test('menu closes on link click, Esc, and resize to desktop', () => {
  assert.ok(html.includes('a.addEventListener("click", closeMenu)'));
  assert.ok(html.includes('e.key === "Escape"'));
  assert.ok(html.includes('menuToggle.focus()'));
  assert.ok(html.includes('window.innerWidth > 900) closeMenu()'));
  assert.ok(html.includes('setAttribute("aria-expanded"'));
});

test('title, pricing, and no em dashes preserved', () => {
  assert.ok(html.includes('<title>Nautilus | For e-commerce brands</title>'));
  assert.ok(html.includes('>1,000</span> scans'));
  assert.ok(html.includes('>5,000</span> scans'));
  assert.ok(!html.includes('\u2014'));
});


test('mobile header keeps a Start free button beside the hamburger', () => {
  assert.ok(html.includes('<a class="btn btn-primary mobile-start" id="mobile-start" href="/signup">Start free</a>'));
  const header = html.split('<header>')[1].split('</header>')[0];
  assert.ok(header.indexOf('id="mobile-start"') < header.indexOf('id="menu-toggle"'));
  assert.ok(html.includes('.mobile-start{display:none}'));
  assert.ok(html.includes('.mobile-start{display:inline-flex;margin-left:auto;min-height:44px'));
  assert.ok(html.includes('.menu-toggle{display:inline-flex;margin-left:0;flex:none}'));
  // Signed-in visitors get Dashboard instead of a signup loop.
  assert.ok(html.includes('var mobileStart = $("mobile-start")'));
  assert.ok(html.includes('mobileStart.textContent = "Dashboard"'));
});

test('landing mobile audit: tap targets, input zoom, narrow screens', () => {
  assert.ok(html.includes('input[type=text],input[type=email],select,textarea{font-size:16px}'));
  assert.ok(html.includes('.gate-close{width:44px;height:44px}'));
  assert.ok(html.includes('input[type=range]{height:44px}'));
  assert.ok(html.includes('header.menu-open .mobile-menu{max-height:calc(100dvh - 66px);overflow-y:auto'));
  assert.ok(html.includes('@media(max-width:420px)'));
  assert.ok(html.includes('.mobile-start{padding:9px 14px;font-size:13.5px}'));
  assert.ok(html.includes('@media(max-width:340px)'));
});

test('dashboard and admin mobile audit: header fit and tap targets', () => {
  for (const page of ['dashboard.html', 'admin.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
    assert.ok(src.includes('aria-controls="sidebar"'), page);
    assert.ok(src.includes('.nav-toggle{width:44px;height:44px;flex:none}'), page);
    assert.ok(src.includes('.sidebar .side-item{min-height:44px}'), page);
    assert.ok(src.includes('.drawer-close{width:44px;height:44px}'), page);
    assert.ok(src.includes('input,select,textarea{font-size:16px}'), page);
    assert.ok(src.includes('.table-wrap{max-width:100%;overflow-x:auto'), page);
    assert.ok(src.includes('@media(max-width:420px)'), page);
    assert.ok(!src.includes('\u2014'), page);
  }
  const dash = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  // Account cards stack on phones instead of staying in two inline columns.
  assert.ok(dash.includes('<div class="grid account-grid">'));
  assert.ok(!dash.includes('class="grid" style="grid-template-columns'));
  assert.ok(dash.includes('@media(max-width:700px){.account-grid{grid-template-columns:minmax(0,1fr)}}'));
  assert.ok(dash.includes('.int-status{display:none}'));
  const admin = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  assert.ok(admin.includes('.manage-group .btn{min-height:44px}'));
  assert.ok(admin.includes('.user-link{min-height:44px'));
});

test('night mode and log out: company popup on both', () => {
  for (const page of ['dashboard.html', 'admin.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
    const header = src.split('<header>')[1].split('</header>')[0];
    assert.ok(!header.includes('id="theme-toggle"'), page);
    assert.ok(!header.includes('id="logout"'), page);
    assert.ok(src.includes('state.textContent=dark?"On":"Off"'), page);
    assert.ok(src.includes('localStorage.setItem("nautilus-theme",next)'), page);
  }
  const dash = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  const dashSidebar = dash.split('id="sidebar"')[1].split('</nav>')[0];
  assert.ok(dashSidebar.includes('id="theme-toggle"'));
  assert.ok(dashSidebar.includes('id="logout"'));
  const hub = dash.slice(dash.indexOf('<section class="section" data-section="settings">'),
    dash.indexOf('<section class="section" data-section="billing">'));
  assert.ok(!hub.includes('id="theme-toggle"'));
  assert.ok(!hub.includes('<strong>Night mode</strong>'));
  assert.ok(!hub.includes('id="logout"'));
  assert.ok(dashSidebar.includes('id="theme-state">Off</span>'));
  const admin = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  const adminSidebar = admin.split('id="sidebar"')[1].split('</nav>')[0];
  assert.ok(adminSidebar.includes('class="company-menu-item theme-toggle" id="theme-toggle"'));
  assert.ok(adminSidebar.includes('Night mode<span class="menu-state theme-state" id="theme-state">Off</span>'));
  assert.ok(adminSidebar.includes('class="company-menu-item" id="logout"'));
  assert.ok(adminSidebar.indexOf('id="theme-toggle"') < adminSidebar.indexOf('id="logout"'));
});
