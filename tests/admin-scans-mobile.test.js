// Admin Scans log mobile cards (Jan 1 2027): the seven-column
// desktop table becomes one stacked card per scan on phones.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const admin = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
const tail = admin.slice(admin.indexOf('Admin Scans log mobile cards'));

test('phone scans log uses cards instead of squeezed columns', () => {
  assert.ok(tail.includes('@media(max-width:700px){'));
  assert.ok(tail.includes(
    '.section[data-section="checks"] .panel{padding:14px;border-radius:20px;overflow:visible}'));
  assert.ok(tail.includes(
    '.section[data-section="checks"] .table-wrap{overflow:visible;max-width:100%}'));
  assert.ok(tail.includes(
    'table.checks-table{display:block;width:100%;min-width:0;table-layout:auto}'));
  assert.ok(tail.includes('table.checks-table tbody{display:grid;gap:12px;min-width:0}'));
  assert.ok(tail.includes(
    'table.checks-table tbody tr:not(.scan-detail-row){display:grid;grid-template-columns:minmax(0,1fr) auto;'));
  assert.ok(tail.includes('table.checks-table td:nth-child(2){grid-column:1/-1;grid-row:2;'));
  assert.ok(tail.includes('table.checks-table td:nth-child(6){grid-column:1/-1;grid-row:4;'));
  assert.ok(tail.includes('content:attr(data-label)'));
  assert.ok(tail.includes('@media(max-width:380px){'));
});

test('scan data labels and What ran action are preserved', () => {
  for (const label of ['Date', 'Email', 'Source', 'Verdict', 'Risk', 'Claim', 'Detail']) {
    assert.ok(admin.includes(`data-label="${label}"`), label);
  }
  assert.ok(admin.includes('class="scan-detail-toggle"'));
  assert.ok(admin.includes('aria-expanded="false" data-scan-detail="'));
  assert.ok(admin.includes('scanDetailBodyHtml(c)'));
  assert.ok(tail.includes(
    'table.checks-table tr.scan-detail-row[hidden]{display:none!important}'));
  assert.ok(tail.includes(
    'table.checks-table .scan-detail-toggle{display:flex;align-items:center;justify-content:center;width:100%;min-height:44px;'));
});

test('mobile sidebar and detail drawer own their scroll', () => {
  const drawer = admin.slice(admin.indexOf('Admin mobile drawer scroll'));
  assert.ok(drawer.includes('@media(max-width:900px){'));
  assert.ok(drawer.includes(
    '.sidebar{top:73px;height:calc(100dvh - 73px);max-height:calc(100dvh - 73px);overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;touch-action:pan-y;'));
  assert.ok(drawer.includes('padding-bottom:calc(18px + env(safe-area-inset-bottom))'));
  assert.ok(drawer.includes('.sidebar>.side-spacer{flex:1 0 16px;min-height:16px}'));
  assert.ok(drawer.includes(
    '.drawer{top:73px;height:calc(100dvh - 73px);max-height:calc(100dvh - 73px);width:min(460px,100vw);overflow:hidden}'));
  assert.ok(drawer.includes(
    '.drawer-body{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;touch-action:pan-y;'));
  assert.ok(drawer.includes('padding-bottom:calc(36px + env(safe-area-inset-bottom))'));
});
