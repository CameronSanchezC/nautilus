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
test('mobile settings pills wrap, never sideways scroll', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings fix (Dec 31 2026)'));
  assert.ok(tail.includes('@media(max-width:640px){'));
  // Back and Settings share one compact row.
  assert.ok(tail.includes(
    'body.settings-open .settings-nav{display:grid;grid-template-columns:minmax(0,1fr) auto;'));
  assert.ok(tail.includes('body.settings-open .settings-nav-title{margin:0;font-size:16px;text-align:right}'));
  // All seven pills wrap to visible rows, no cut-off scroll.
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-list{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:6px;overflow:visible;'));
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-item{flex:0 1 auto;width:auto;min-height:38px;padding:7px 11px;font-size:13.5px;'));
  assert.ok(!tail.includes('overflow-x:auto;padding-bottom:6px'),
    'no mystery sideways pill scroll on phones');
});

test('mobile settings heading and profile rows are compact', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings fix (Dec 31 2026)'));
  assert.ok(tail.includes('body.settings-open .section-head h1{font-size:24px;line-height:1.2}'));
  assert.ok(tail.includes('body.settings-open main>.section.active{padding:18px 14px 56px}'));
  // Label left, value right, same line; no tall stacked rows.
  assert.ok(tail.includes(
    'body.settings-open .profile-rows .field,body.settings-open .profile-static{grid-template-columns:92px minmax(0,1fr);align-items:center;gap:12px;padding:10px 0}'));
  assert.ok(tail.includes(
    'body.settings-open .account .field .profile-value{font-size:15px;padding:0;text-align:right;overflow-wrap:anywhere}'));
  // Email smaller, right aligned, Verified pill below it.
  assert.ok(tail.includes(
    'body.settings-open .profile-static dd{display:flex;flex-direction:column;align-items:flex-end;gap:4px;font-size:14px;text-align:right;word-break:normal;overflow-wrap:anywhere}'));
  assert.ok(tail.includes('body.settings-open .verified-pill{margin-left:0;'));
  // Compact logo row and card padding.
  assert.ok(tail.includes('body.settings-open .logo-preview{width:48px;height:48px;'));
  assert.ok(tail.includes('body.settings-open .logo-note{display:block;font-size:12.5px;'));
  assert.ok(tail.includes(
    'body.settings-open .account-grid .card,body.settings-open [data-section="billing"] .panel,body.settings-open [data-section="team"] .panel,body.settings-open [data-section="integrations"] .panel{padding:16px 14px;'));
  // Narrow phones keep the same one-line rows.
  assert.ok(tail.includes(
    'body.settings-open .profile-rows .field,body.settings-open .profile-static{grid-template-columns:84px minmax(0,1fr);gap:10px}'));
});

test('other mobile settings pages cannot overflow sideways', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings fix (Dec 31 2026)'));
  assert.ok(tail.includes('body.settings-open input,body.settings-open select,body.settings-open textarea{width:100%;max-width:100%;min-width:0;box-sizing:border-box}'));
  assert.ok(tail.includes('body.settings-open .billing-actions .btn{flex:1 1 auto;max-width:100%;'));
  assert.ok(tail.includes('body.settings-open .billing-rows{grid-template-columns:104px minmax(0,1fr);font-size:14px}'));
  assert.ok(tail.includes('body.settings-open .invoice-main{flex:1 1 140px;min-width:0;overflow-wrap:anywhere}'));
  assert.ok(tail.includes('body.settings-open .team-who{flex:1 1 160px;min-width:0;overflow-wrap:anywhere}'));
  assert.ok(tail.includes('body.settings-open #team-invite-email{flex:1 1 100%!important;min-width:0!important}'));
  assert.ok(tail.includes('body.settings-open [data-section="integrations"] .int-body{padding:0 12px 14px}'));
  assert.ok(tail.includes('body.settings-open #key-name{flex:1 1 100%;min-width:0}'));
  assert.ok(tail.includes('body.settings-open .notify-row{gap:12px;padding:12px 0}'));
});
