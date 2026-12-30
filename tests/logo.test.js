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
