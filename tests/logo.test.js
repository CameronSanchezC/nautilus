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
