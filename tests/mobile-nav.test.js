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

test('mobile menu links: how, pricing, faq, log in, sign up CTA', () => {
  const menu = html.split('id="mobile-menu"')[1].split('</nav>')[0];
  assert.ok(menu.includes('<a href="#how">How it works</a>'));
  assert.ok(menu.includes('<a href="#pricing">Pricing</a>'));
  assert.ok(menu.includes('<a href="#faq">FAQ</a>'));
  assert.ok(menu.includes('id="mobile-auth-link" href="/login">Log in</a>'));
  assert.ok(menu.includes('mobile-signup" href="/signup">Sign up</a>'));
});

test('mobile CSS: solid header, toggle shown, desktop cta hidden', () => {
  const mobile = html.split('@media(max-width:900px){')[2];
  assert.ok(mobile.includes('header{background:rgba(5,9,11,.97)'));
  assert.ok(mobile.includes('.menu-toggle{display:inline-flex}'));
  assert.ok(mobile.includes('.header-cta{display:none}'));
  assert.ok(mobile.includes('header.menu-open .mobile-menu{display:block'));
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
  assert.ok(html.includes('<title>Nautilus | Fraud Prevention</title>'));
  assert.ok(html.includes('1,000 checks'));
  assert.ok(html.includes('5,000 checks'));
  assert.ok(!html.includes('\u2014'));
});
