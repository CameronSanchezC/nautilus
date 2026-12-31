// Party mode tests. Run: node --test tests/party-mode.test.js
// Admin-only laser overlay, toggled from the sidebar drawer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const admin = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
const dashboard = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');

test('party mode toggle sits in the admin sidebar, off by default', () => {
  const sidebar = admin.split('id="sidebar"')[1].split('</nav>')[0];
  assert.ok(sidebar.includes('id="party-toggle"'));
  assert.ok(sidebar.includes('Party mode'));
  assert.ok(sidebar.includes('id="party-state">Off</span>'));
  assert.ok(sidebar.includes('aria-pressed="false"'));
  // Between Night mode and Log out, with the other drawer controls.
  assert.ok(sidebar.indexOf('id="theme-toggle"') < sidebar.indexOf('id="party-toggle"'));
  assert.ok(sidebar.indexOf('id="party-toggle"') < sidebar.indexOf('id="logout"'));
  // No data-nav, so toggling never triggers section navigation.
  const btn = sidebar.split('id="party-toggle"')[0].split('<button').pop();
  assert.ok(!btn.includes('data-nav'));
});

test('party mode is admin only, not on the customer dashboard', () => {
  assert.ok(!dashboard.includes('party-toggle'));
  assert.ok(!dashboard.includes('Party mode'));
});

test('lasers overlay never blocks clicks and is decorative', () => {
  assert.ok(admin.includes('.party-lasers{position:fixed;inset:0'));
  assert.ok(admin.includes('pointer-events:none'));
  assert.ok(admin.includes('canvas.className="party-lasers"'));
  assert.ok(admin.includes('canvas.setAttribute("aria-hidden","true")'));
});

test('toggle turns lasers on and off, Esc stops them', () => {
  assert.ok(admin.includes('btn.addEventListener("click",function(){setParty(!on);})'));
  assert.ok(admin.includes('state.textContent=on?"On":"Off"'));
  assert.ok(admin.includes('aria-pressed",on?"true":"false"'));
  assert.ok(admin.includes('e.key==="Escape"'));
  assert.ok(admin.includes('cancelAnimationFrame(raf)'));
  assert.ok(admin.includes('canvas.style.display="none"'));
});

test('beams come from everywhere: corners and edge midpoints', () => {
  assert.ok(admin.includes('[0,0],[w,0],[0,h],[w,h]'));
  assert.ok(admin.includes('[w/2,0],[w/2,h],[0,h/2],[w,h/2]'));
  assert.ok(admin.includes('requestAnimationFrame(draw)'));
  assert.ok(admin.includes('prefers-reduced-motion: reduce'));
});

test('rave flash pulses full screen, capped rate and alpha', () => {
  // Full-screen color fill cycling through the laser colors each beat.
  assert.ok(admin.includes('ctx.fillRect(0,0,w,h)'));
  assert.ok(admin.includes('ctx.fillStyle=colors[Math.floor(beat)%colors.length]'));
  // 2 flashes a second max, alpha capped at 0.30 (photosensitivity safe).
  assert.ok(admin.includes('var beat=time*2;'));
  assert.ok(admin.includes('ctx.globalAlpha=flash*0.30'));
});

test('rave flash is off for prefers-reduced-motion', () => {
  const flashBlock = admin.split('Rave flash')[1].split('ctx.globalCompositeOperation="lighter"')[0];
  assert.ok(flashBlock.includes('if(!reduced){'));
  // Reduced motion still gets the single static laser frame.
  assert.ok(admin.includes('var time=reduced?0:t/1000;'));
  assert.ok(admin.includes('if(!reduced)raf=requestAnimationFrame(draw);'));
});

test('no em dashes in admin', () => {
  assert.ok(!admin.includes('\u2014'));
});
