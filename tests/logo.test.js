// Logo tests. Run: node --test tests/logo.test.js
// Wordmark only: italic serif Nautilus, no spiral mark anywhere user-facing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const PAGES = ['index', 'dashboard', 'admin', 'login', 'signup',
  'reset-password', 'terms', 'privacy', 'refunds'];

test('no spiral mark on any page', () => {
  for (const name of PAGES) {
    const html = read(`public/${name}.html`);
    assert.ok(!/spiral/i.test(html), `${name}: spiral reference left`);
    assert.ok(!html.includes('a44 44'), `${name}: spiral path left`);
    assert.ok(!html.includes('wordmark-spiral'), `${name}: superscript left`);
  }
});

test('italic serif wordmark kept on every page', () => {
  for (const name of PAGES) {
    const html = read(`public/${name}.html`);
    assert.ok(html.includes('<span class="brand-name">Nautilus</span>'),
      `${name}: plain wordmark`);
    assert.ok(/\.brand-name\{[^}]*font-style:italic/.test(html),
      `${name}: italic wordmark style`);
    assert.ok(!html.includes('padding-right:.48em'),
      `${name}: superscript space removed`);
  }
});

test('logo goes to dashboard home for customers and admin home for admin', () => {
  const dashboard = read('public/dashboard.html');
  assert.ok(dashboard.includes(
    '<a class="brand" href="/dashboard" aria-label="Nautilus dashboard home">'),
    'dashboard: logo links to /dashboard');
  assert.ok(!dashboard.includes('<a class="brand" href="/"'),
    'dashboard: logo does not link to the marketing site');

  const admin = read('public/admin.html');
  assert.ok(admin.includes(
    '<a class="brand" href="/admin" aria-label="Nautilus admin home">'),
    'admin: logo links to /admin');
  assert.ok(!admin.includes('<a class="brand" href="/"'),
    'admin: logo does not link to the marketing site');
});

test('favicon is a plain N, no spiral', () => {
  const svg = read('public/assets/favicon.svg');
  assert.ok(svg.includes('>N</text>'));
  assert.ok(!/spiral/i.test(svg));
  assert.ok(!svg.includes('a44 44'));
});

test('no em dashes in changed files', () => {
  for (const name of PAGES) {
    assert.ok(!read(`public/${name}.html`).includes('\u2014'), name);
  }
  assert.ok(!read('public/assets/favicon.svg').includes('\u2014'));
});

const ALL_PAGES = ['index', 'plans', 'dashboard', 'admin', 'login', 'signup',
  'forgot-password', 'reset-password', 'verify-email', 'accept-invite',
  'two-factor-setup', 'terms', 'privacy', 'refunds'];
const WORDMARK = '<span class="brand-name">Nautilus</span>';

test('wordmark stays clean on every page, never registered', () => {
  for (const name of ALL_PAGES) {
    const html = read(`public/${name}.html`);
    assert.ok(html.includes(WORDMARK), `${name}: clean wordmark`);
    assert.ok(!html.includes('class="tm"'), `${name}: TM superscript left`);
    assert.ok(!html.includes('.brand-name .tm'), `${name}: TM style left`);
    assert.ok(!html.includes('®'), `${name}: registered symbol used`);
    assert.ok(!html.includes('&reg;'), `${name}: registered entity used`);
    const title = html.match(/<title>[^<]*<\/title>/)[0];
    assert.ok(!title.includes('™'), `${name}: title stays clean`);
  }
  // Header plus footer wordmarks on the two marketing pages.
  for (const name of ['index', 'plans']) {
    const html = read(`public/${name}.html`);
    assert.strictEqual(html.split(WORDMARK).length - 1, 2,
      `${name}: header and footer wordmarks`);
  }
  // TM appears only in the footer notice on footer pages, nowhere else.
  for (const name of ALL_PAGES) {
    const html = read(`public/${name}.html`);
    const tmCount = html.split('™').length - 1;
    const expected = ['index', 'plans', 'terms', 'privacy', 'refunds']
      .includes(name) ? 1 : 0;
    assert.strictEqual(tmCount, expected, `${name}: TM only in footer notice`);
  }
});

test('footer trademark notice, no invented owner', () => {
  for (const name of ['index', 'plans', 'terms', 'privacy', 'refunds']) {
    const html = read(`public/${name}.html`);
    assert.ok(html.includes('&copy; 2026 Nautilus. Nautilus™ is our trademark.'),
      `${name}: footer copyright and trademark notice`);
  }
});

test('email footer carries TM, header and subjects stay clean', () => {
  const email = read('lib/email.js');
  assert.ok(email.includes("'Nautilus™'"), 'email text sign-off TM');
  assert.ok(email.includes('Nautilus™ is our trademark.'),
    'email HTML footer trademark notice');
  assert.ok(!email.includes('>™</sup>'), 'email header wordmark stays clean');
  assert.ok(!email.includes('®'), 'email: registered symbol used');
  for (const line of email.split('\n')) {
    if (/subject/i.test(line)) {
      assert.ok(!line.includes('™'), `subject stays clean: ${line.trim()}`);
    }
  }
});
