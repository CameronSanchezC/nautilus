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
test('mobile settings is a list view, no pills or top strip', () => {
  const tail = dash.slice(dash.indexOf('mobile Settings list (Dec 31 2026)'));
  assert.ok(tail.includes('@media(max-width:900px){'));
  // List view hides content; detail view hides the list.
  assert.ok(tail.includes('body.settings-open.settings-list main>.section.active{display:none}'));
  assert.ok(tail.includes('body.settings-open.settings-detail .settings-nav{display:none}'));
  // Full-width rows with chevrons.
  assert.ok(tail.includes(
    'body.settings-open .settings-nav-item{display:flex;align-items:center;justify-content:space-between;width:100%;min-height:56px;'));
  assert.ok(tail.includes('body.settings-open .settings-chev{display:block;'));
  assert.ok(tail.includes('.settings-chev,.settings-list-back{display:none}'),
    'chevrons and list back hidden on desktop');
  // Back to list on detail pages.
  assert.ok(dash.includes('id="settings-list-back">&larr; Settings</button>'));
  assert.ok(tail.includes('body.settings-open.settings-detail .settings-list-back{display:block;'));
  // Routing state: Settings opens list, row tap and deep links open detail.
  assert.ok(dash.includes('settingsListView = true; }'));
  assert.ok(dash.includes('if (b.classList.contains("settings-nav-item")) settingsListView = false;'));
  assert.ok(dash.includes('document.body.classList.toggle("settings-list", inSettings && settingsListView)'));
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
