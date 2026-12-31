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
