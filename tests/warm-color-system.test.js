// Warm color & button brief: cream/sand/brown/espresso/taupe/white
// across landing, pricing, dashboard, and admin. Status colors stay
// functional only; no navy/teal brand palette remains on these surfaces.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const pub = path.join(__dirname, '..', 'public');
const surfaces = ['index.html', 'plans.html', 'dashboard.html', 'admin.html'];
const read = (f) => fs.readFileSync(path.join(pub, f), 'utf8');

const lum = (hex) => {
  const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('warm tokens and button hierarchy on every surface', () => {
  for (const f of surfaces) {
    const html = read(f);
    for (const token of ['--cream:#F4EFE6', '--sand:#E5D8C5',
      '--sand-hover:#D8C6AE', '--brown:#76563F', '--espresso:#35291F',
      '--taupe:#A58A70', '--white:#FFFFFF',
      '--status-low-bg:#DDF4EA', '--status-low-text:#176B48',
      '--status-review-bg:#FFF0D9', '--status-review-text:#925A12',
      '--status-high-bg:#FCE5E5', '--status-high-text:#A83232']) {
      assert.ok(html.includes(token), f + ' ' + token);
    }
    // Primary espresso/cream, hover brown; secondary outlined taupe;
    // tertiary sand; dark-section cream; muted disabled; 9px radius.
    for (const rule of [
      '.btn{border-radius:9px;font-weight:600',
      'transition:background-color .18s ease,color .18s ease,border-color .18s ease',
      '.btn-primary,.btn-dark{background:#35291F;color:#F4EFE6;border:1px solid #35291F}',
      'background:#76563F;border-color:#76563F;color:#F4EFE6',
      '.btn-white,.btn-light{background:#F4EFE6;color:#35291F;border:1px solid #A58A70}',
      '.btn-ghost{background:#FFFFFF;color:#35291F;border:1px solid #A58A70}',
      '.btn-ghost:hover:not([disabled]){background:#E5D8C5',
      '.btn-tertiary{background:#E5D8C5;color:#35291F;border:1px solid #E5D8C5}',
      '.btn-tertiary:hover:not([disabled]){background:#D8C6AE',
      '.btn-outline{background:transparent;color:#F4EFE6',
      '.btn[disabled],.btn:disabled{background:#EFE7D8;color:#8A7967',
      'cursor:not-allowed',
      ':focus-visible{outline:3px solid rgba(118,86,63,.65);outline-offset:2px}',
    ]) assert.ok(html.includes(rule), f + ' ' + rule);
    // No navy/teal brand palette left behind.
    const lower = html.toLowerCase();
    for (const gone of ['#101c2c', '#16263a', '#20b89a', '#159b82',
      '#12806b', '#0e7563', '#082b27', '#f5f7fa', '#e9eef4', '#64748b',
      'var(--teal', 'var(--navy', 'var(--sky', 'var(--sage']) {
      assert.ok(!lower.includes(gone), f + ' still has ' + gone);
    }
  }
});

test('warm pairings and status colors pass WCAG AA', () => {
  for (const [fg, bg] of [
    ['#F4EFE6', '#35291F'], // primary
    ['#F4EFE6', '#76563F'], // primary hover
    ['#35291F', '#F4EFE6'], // secondary / dark-section
    ['#35291F', '#FFFFFF'], // secondary
    ['#35291F', '#E5D8C5'], // tertiary / secondary hover
    ['#35291F', '#D8C6AE'], // tertiary hover
    ['#776552', '#F4EFE6'], // muted text on cream
    ['#776552', '#FFFFFF'], // muted text on white
    ['#176B48', '#DDF4EA'], // low risk
    ['#925A12', '#FFF0D9'], // needs review
    ['#A83232', '#FCE5E5'], // high risk
    ['#A83232', '#FFFFFF'], // danger button
  ]) assert.ok(ratio(fg, bg) >= 4.5, fg + ' on ' + bg);
});

test('app surfaces keep sand tertiary, danger, and warm dark mode', () => {
  for (const f of ['dashboard.html', 'admin.html']) {
    const html = read(f);
    for (const rule of [
      '--btn-bg:#35291F;--btn-text:#F4EFE6;--btn-border:#35291F',
      '.btn-xs{background:#E5D8C5;color:#35291F',
      '.btn-danger{background:#FFFFFF;color:#A83232;border:1px solid #A83232}',
      '.side-item{border-radius:9px}',
      '.side-item.active{background:#EFE7D8;color:#35291F}',
      'html[data-theme="dark"] .btn-primary',
      'background:#F4EFE6;color:#35291F;border-color:#F4EFE6',
      '--bg:#241A13', '--card:#2B211A',
    ]) assert.ok(html.includes(rule), f + ' ' + rule);
  }
});

test('inverted scheme: pure white grounds, cream cards', () => {
  const index = read('index.html');
  // Landing grounds are pure white; outer cards are cream #F4EFE6.
  for (const rule of [
    'body{background:#FFFFFF;',
    '.sec-light{background-color:#FFFFFF',
    '.sec-off{background-color:#FFFFFF',
    '.sec-white{background-color:#FFFFFF',
    '.channels{background:#FFFFFF;',
    '.stats-band{background:#FFFFFF;',
    'background:#FFFFFF;background-color:#FFFFFF;padding:168px',
    '.console{color:var(--ink);background:#F4EFE6;',
    '.row-item{', 'background:#F4EFE6;border-radius:24px',
    '.sec-off .step{border-color:#EFE7D8;background:#F4EFE6}',
    '.sec-off .walk{border-color:#EFE7D8;background:#F4EFE6;',
    '.crm-row.crm-live{background:#F4EFE6;',
    '.privacy-card{padding:28px;border:1px solid #EFE7D8;' +
      'border-radius:22px;background:#F4EFE6}',
    '.faq-item{border:1px solid rgba(230,225,212,.95);' +
      'border-radius:20px;background:#F4EFE6;',
    '.checker-card{min-width:0;max-width:100%;background:#F4EFE6;',
    '.gate-card{position:relative;width:100%;max-width:520px;' +
      'background:#F4EFE6;',
    '.stat-free{background:#F4EFE6;', '.stat-price{background:#F4EFE6;',
    // Inner fields/replies stay white inside cream cards.
    '.console-reply{margin-top:20px;background:#FFFFFF;',
    '.console-photo{position:relative;aspect-ratio:4/3;min-height:230px;' +
      'border-radius:18px;background:#FFFFFF;',
  ]) assert.ok(index.includes(rule), 'index.html ' + rule);
  assert.ok(!index.includes('.sec-light{background-color:#F4EFE6'));
  assert.ok(!index.includes('.stats-band{background:linear-gradient'));

  for (const f of ['dashboard.html', 'admin.html']) {
    const html = read(f);
    for (const rule of [
      ':root{--bg:#FFFFFF;', '--card:#F4EFE6;--surface:#F4EFE6;',
      '--surface-2:#FFFFFF;', // inner fields/insets stay white
      '.panel,.card,.a-card,.health-strip{background:#F4EFE6;',
      'media="(prefers-color-scheme: light)" content="#FFFFFF"',
      // Dark mode is unchanged.
      '--bg:#241A13', '--card:#2B211A',
    ]) assert.ok(html.includes(rule), f + ' ' + rule);
    assert.ok(!html.includes(':root{--bg:#F4EFE6'), f + ' cream ground gone');
    assert.ok(!html.includes('#FDFBF7'), f + ' off-white card gradient gone');
  }

  const plans = read('plans.html');
  for (const rule of [
    'body{background:#FFFFFF;',
    '.table-shell{overflow-x:auto;border:1px solid var(--line);' +
      'border-radius:24px;background:#F4EFE6;',
    '.growth-col{background:#F4EFE6}',
    '.mobile-plan{background:#F4EFE6;',
    // Group header band stays white inside the cream table card.
    '.group-row th{background:#FFFFFF;',
  ]) assert.ok(plans.includes(rule), 'plans.html ' + rule);
});
