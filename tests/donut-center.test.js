// Donut and usage-ring center labels stay inside the hole: two
// short lines, capped width, smaller tighter type. The admin donut
// has no center text, so nothing to overlap there.
// Run: node --test tests/donut-center.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dash = fs.readFileSync(path.join(root, 'public/dashboard.html'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');

test('verdict donut center label fits the hole', () => {
  assert.ok(dash.includes('<span class="l">recent<br>checks</span>'),
    'label is two lines');
  assert.ok(!dash.includes('>recent checks</span>'),
    'no single wide label line');
  assert.ok(dash.includes(
    '.donut-center .l{font-size:9.5px;letter-spacing:.08em;line-height:1.3;'));
  assert.ok(dash.includes('max-width:72px'), 'label width capped in hole');
  assert.ok(dash.includes(
    '.donut-center{position:absolute;inset:0;') &&
    dash.includes('padding:0 26px;box-sizing:border-box'),
    'center stack padded inside the ring');
});

test('usage ring center label fits the hole', () => {
  assert.ok(dash.includes('<span class="of">of your<br>limit</span>'));
  assert.ok(dash.includes(
    '.ring-center .of{font-size:9.5px;letter-spacing:.08em;line-height:1.3;'));
  assert.ok(dash.includes('max-width:76px'));
});

test('dashboard numbers use commas and plan names are capitalized', () => {
  assert.ok(dash.includes(
    'function fmt(n){ return Number(n || 0).toLocaleString("en-US"); }'));
  for (const needle of [
    '$("used").textContent = fmt(u.used);',
    '"of " + fmt(u.limit) + " checks"',
    'fmt(u.remaining) + " checks left on your " + cap(u.plan)',
    '"of " + fmt(u.limit) + " on your " + cap(u.plan) + " plan"',
    'fmt(u.checksLimit) + " checks/mo"',
    'fmt(u.checksLimit) + " checks/month"',
  ]) assert.ok(dash.includes(needle), needle);
  assert.ok(!dash.includes('" checks left on your " + u.plan'),
    'no lowercase plan name in usage note');
  assert.ok(admin.includes(
    'Number(c.checksLimit || 0).toLocaleString("en-US")'),
    'admin checks limit uses commas');
});

test('admin donut has no center text to overlap', () => {
  assert.ok(!admin.includes('donut-center"><span'));
  assert.ok(admin.includes('class="donut-svg"'));
});
