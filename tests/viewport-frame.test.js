// Mobile outer frame (Dec 31 2026): without viewport-fit=cover and a
// matching theme-color, iOS Safari paints its own grey around the safe
// area, reading as an inset rounded frame around the whole page.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const pub = path.join(__dirname, '..', 'public');
const pages = fs.readdirSync(pub).filter((f) => f.endsWith('.html'));

test('every page covers the safe area with a theme color', () => {
  assert.ok(pages.length >= 15);
  for (const f of pages) {
    const s = fs.readFileSync(path.join(pub, f), 'utf8');
    assert.ok(s.includes('viewport-fit=cover'), f + ' viewport-fit');
    assert.ok(s.includes('name="theme-color"'), f + ' theme-color');
    assert.ok(s.includes('viewport-fit frame fix'), f + ' frame css');
    assert.ok(s.includes('min-height:100dvh'), f + ' dvh');
    assert.ok(s.includes('overscroll-behavior-y:none'), f + ' overscroll');
  }
});

test('dashboard and admin theme color matches bg in both modes', () => {
  for (const f of ['dashboard.html', 'admin.html']) {
    const s = fs.readFileSync(path.join(pub, f), 'utf8');
    assert.ok(s.includes('media="(prefers-color-scheme: light)" content="#FFFFFF"'), f);
    assert.ok(s.includes('media="(prefers-color-scheme: dark)" content="#241A13"'), f);
    // Manual night-mode choice syncs the browser chrome too.
    assert.ok(s.includes('meta[name="theme-color"]'), f + ' sync');
    assert.ok(s.includes('header{background:var(--bg);backdrop-filter:none'), f + ' solid header');
    assert.ok(s.includes('html{background:var(--bg);overscroll-behavior-y:none}'), f);
  }
});

test('every page top is white in light mode', () => {
  const index = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.ok(index.includes('name="theme-color" content="#FFFFFF"'), 'index.html');
  assert.ok(!index.includes('class="announce"'), 'no announcement bar');
  // No brown or cool-gray browser chrome / overscroll on any page.
  for (const f of pages) {
    const s = fs.readFileSync(path.join(pub, f), 'utf8');
    assert.ok(!s.includes('content="#35291F"'), f + ' brown theme');
    assert.ok(!s.includes('#f4f5f3'), f + ' gray theme');
    assert.ok(!s.includes('html{background:#35291F'), f + ' brown overscroll');
  }
  const plans = fs.readFileSync(path.join(pub, 'plans.html'), 'utf8');
  assert.ok(plans.includes('name="theme-color" content="#FFFFFF"'), 'plans.html');
  assert.ok(plans.includes('html{background:#FFFFFF;overscroll-behavior-y:none}'));
  assert.ok(plans.includes('header{background:#FFFFFF}'));
  const login = fs.readFileSync(path.join(pub, 'login.html'), 'utf8');
  assert.ok(login.includes('media="(prefers-color-scheme: light)" content="#FFFFFF"'));
  assert.ok(login.includes('media="(prefers-color-scheme: dark)" content="#050505"'));
  assert.ok(login.includes('header{background:var(--bg)}'));
});
