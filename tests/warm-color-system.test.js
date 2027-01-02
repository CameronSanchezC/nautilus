// White/black/cream palette: white grounds, black text/buttons,
// cream cards, black text/buttons, no accent color.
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

test('white/black/cream tokens and button hierarchy on every surface', () => {
  for (const f of surfaces) {
    const html = read(f);
    for (const token of ['--cream:#F4EFE6', '--sand:#E6DFD0',
      '--sand-hover:#D9D2C0', '--brown:#333333', '--espresso:#161616',
      '--taupe:#A39C8D', '--white:#FFFFFF',
      '--status-low-bg:#DDF4EA', '--status-low-text:#176B48',
      '--status-review-bg:#EFE7D8', '--status-review-text:#333333',
      '--status-high-bg:#FCE5E5', '--status-high-text:#A83232']) {
      assert.ok(html.includes(token), f + ' ' + token);
    }
    // Primary black/cream, hover charcoal; secondary outlined;
    // tertiary pale cream; dark-section cream; muted disabled; 9px radius.
    for (const rule of [
      '.btn{border-radius:9px;font-weight:600',
      'transition:background-color .18s ease,color .18s ease,border-color .18s ease',
      '.btn-primary,.btn-dark{background:#161616;color:#F4EFE6;border:1px solid #161616}',
      'background:#333333;border-color:#333333;color:#F4EFE6',
      '.btn-white,.btn-light{background:#F4EFE6;color:#161616;border:1px solid #A39C8D}',
      '.btn-ghost{background:#FFFFFF;color:#161616;border:1px solid #A39C8D}',
      '.btn-ghost:hover:not([disabled]){background:#E6DFD0',
      '.btn-tertiary{background:#E6DFD0;color:#161616;border:1px solid #E6DFD0}',
      '.btn-tertiary:hover:not([disabled]){background:#D9D2C0',
      '.btn-outline{background:transparent;color:#F4EFE6',
      '.btn[disabled],.btn:disabled{background:#EFE7D8;color:#7A766C',
      'cursor:not-allowed',
      ':focus-visible{outline:3px solid rgba(22,22,22,.9);outline-offset:2px}',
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
    ['#F4EFE6', '#161616'], // primary
    ['#F4EFE6', '#333333'], // primary hover
    ['#161616', '#F4EFE6'], // secondary / dark-section
    ['#161616', '#FFFFFF'], // secondary
    ['#161616', '#E6DFD0'], // tertiary / secondary hover
    ['#161616', '#D9D2C0'], // tertiary hover
    ['#666666', '#F4EFE6'], // muted text on cream
    ['#666666', '#FFFFFF'], // muted text on white
    ['#176B48', '#DDF4EA'], // low risk
    ['#333333', '#EFE7D8'], // needs review
    ['#A83232', '#FCE5E5'], // high risk
    ['#A83232', '#FFFFFF'], // danger button
  ]) assert.ok(ratio(fg, bg) >= 4.5, fg + ' on ' + bg);
});

test('app surfaces keep sand tertiary, danger, and warm dark mode', () => {
  for (const f of ['dashboard.html', 'admin.html']) {
    const html = read(f);
    for (const rule of [
      '--btn-bg:#161616;--btn-text:#F4EFE6;--btn-border:#161616',
      '.btn-xs{background:#E6DFD0;color:#161616',
      '.btn-danger{background:#FFFFFF;color:#A83232;border:1px solid #A83232}',
      '.side-item{border-radius:9px}',
      '.side-item.active{background:#EFE7D8;color:#161616}',
      'html[data-theme="dark"] .btn-primary',
      'background:#F4EFE6;color:#161616;border-color:#F4EFE6',
      '--bg:#0D0D0D', '--card:#1C1C1C',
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
    'background:#FFFFFF;background-color:#FFFFFF;padding:132px',
    '.console{color:var(--ink);background:#F4EFE6;',
    '.row-item{', 'background:#F4EFE6;border-radius:24px',
    '.sec-off .step{border-color:#EFE7D8;background:#F4EFE6}',
    '.crm-row.crm-live{background:#F4EFE6;',
    '.privacy-card{padding:28px;border:1px solid #EFE7D8;' +
      'border-radius:22px;background:#F4EFE6}',
    '.faq-item{border:1px solid rgba(230,225,212,.95);' +
      'border-radius:20px;background:#F4EFE6;',
    '.checker-card{min-width:0;max-width:100%;background:#F4EFE6;',
    '.gate-card{position:relative;width:100%;max-width:520px;' +
      'background:#F4EFE6;',
    // Inner fields/replies stay white inside cream cards.
    '.console-reply{margin-top:20px;background:#FFFFFF;',
    '.console-photo{position:relative;width:100%;max-width:100%;min-width:0;min-height:0;aspect-ratio:4/3;' +
      'border-radius:18px;background:#FFFFFF;',
  ]) assert.ok(index.includes(rule), 'index.html ' + rule);
  assert.ok(!index.includes('.sec-light{background-color:#F4EFE6'));
  assert.ok(!index.includes('stats-band'));

  for (const f of ['dashboard.html', 'admin.html']) {
    const html = read(f);
    for (const rule of [
      ':root{--bg:#FFFFFF;', '--card:#F4EFE6;--surface:#F4EFE6;',
      '--surface-2:#FFFFFF;', // inner fields/insets stay white
      '.panel,.card,.a-card,.health-strip{background:#F4EFE6;',
      'media="(prefers-color-scheme: light)" content="#FFFFFF"',
      // Dark mode is unchanged.
      '--bg:#0D0D0D', '--card:#1C1C1C',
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

test('no brown, olive, bronze, or amber accent anywhere', () => {
  const gone = ['#35291f', '#241a13', '#46362a', '#2e2119', '#76563f',
    '#5f4e3e', '#776552', '#a58a70', '#a97c50', '#232b1b', '#2f3a24',
    '#39462b', '#46543a', '#5b6b3f', '#4c5c36', '#925a12', '#fff0d9',
    'rgba(76,92,54', 'rgba(91,107,63', 'rgba(201,138,74',
    'rgba(180,120,40', '--olive', 'olive', 'bronze'];
  const files = fs.readdirSync(pub).filter((f) => f.endsWith('.html'));
  for (const f of files) {
    const lower = read(f).toLowerCase();
    for (const color of gone) assert.ok(!lower.includes(color), f + ' ' + color);
  }
  const email = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'email.js'), 'utf8').toLowerCase();
  for (const color of gone) assert.ok(!email.includes(color), 'email ' + color);
  // Growth is cream with a black border/badge; hero CTA is small black.
  assert.ok(read('index.html').includes(
    '.price.featured{background:#F4EFE6;color:#161616;border:2px solid #161616'));
  assert.ok(read('index.html').includes(
    '.price.featured .tier{display:inline-flex;align-self:flex-start;background:#161616;color:#F4EFE6'));
  assert.ok(read('plans.html').includes(
    '.mobile-plan.growth{background:#F4EFE6;border:2px solid #161616;color:#161616'));
});

test('auth and legal surfaces carry no teal/slate palette', () => {
  for (const f of ['login.html', 'signup.html', 'forgot-password.html',
    'reset-password.html', 'magic-login.html', 'verify-email.html',
    'confirm-email.html', 'accept-invite.html', 'two-factor-setup.html',
    'privacy.html', 'terms.html', 'refunds.html']) {
    const lower = read(f).toLowerCase();
    for (const gone of ['#08131a', '#2e5a5e', '#1d4044', '#33454b',
      '#3c4c51', '#5a6a6e', '#7fb5b0']) {
      assert.ok(!lower.includes(gone), f + ' still has ' + gone);
    }
    assert.ok(lower.includes('--card:#f4efe6'), f + ' cream card');
  }
});

test('small-text contrast pairs meet AA on white and cream', () => {
  for (const [fg, bg] of [['#161616', '#FFFFFF'], ['#161616', '#F4EFE6'],
    ['#595959', '#FFFFFF'], ['#595959', '#F4EFE6'],
    ['#666666', '#FFFFFF'], ['#F4EFE6', '#161616'],
    ['#F4EFE6', '#333333'], ['#DDD6C6', '#161616']]) {
    assert.ok(ratio(fg, bg) >= 4.5, fg + ' on ' + bg + ' = ' + ratio(fg, bg));
  }
});

test('cream and white with black text, editorial design system', () => {
  const index = read('index.html');
  for (const rule of [
    '/* Cream + white + black text (Jan 2 2027): no accent color.',
    '/* Billion-dollar SaaS design system (Jan 2 2027)',
    '.hero .eyebrow{position:relative;display:inline-block;background:transparent',
    '.hero h1{max-width:980px;margin:26px auto 24px',
    '.console{background:linear-gradient(180deg,var(--paper),var(--cream-3))',
    'box-shadow:var(--shadow-artifact)',
    '.trust-card{margin-top:56px;background:transparent;border:0;border-top:1px solid var(--hairline)',
    '.row-item{background:transparent;border:0;border-bottom:1px solid var(--hairline);border-radius:0',
    '#how .step{background:transparent;border:0;border-left:1px solid var(--hairline);border-radius:0',
    '.channels-grid{gap:0;border:1px solid var(--hairline);border-radius:20px;overflow:hidden',
    '.faq-item{background:transparent;border:0;border-bottom:1px solid var(--hairline);border-radius:0',
    '.final-cta{background:linear-gradient(180deg,var(--paper),var(--cream))',
    'footer{background:var(--paper);border-top:1px solid var(--hairline);color:var(--ink)',
    'footer .brand-name{font-family:var(--serif);font-style:italic;font-size:40px',
    '.price.featured{background:var(--cream);border:2px solid var(--ink)',
  ]) assert.ok(index.includes(rule), 'index ' + rule);
  for (const f of ['plans.html', 'about.html']) {
    assert.ok(read(f).includes('footer{background:var(--paper)'), f + ' white footer');
    assert.ok(read(f).includes('Billion-dollar SaaS design system'), f + ' design system');
  }
  for (const f of ['dashboard.html', 'admin.html']) {
    assert.ok(read(f).includes('--hero-bg:#F4EFE6'), f + ' cream hero');
    assert.ok(read(f).includes('.hero{background:radial-gradient(720px 420px'), f + ' hero');
    assert.ok(read(f).includes('Billion-dollar SaaS design system'), f + ' design system');
  }
  for (const [fg, bg] of [['#161616', '#FFFFFF'], ['#161616', '#F4EFE6'],
    ['#595959', '#FFFFFF'], ['#595959', '#F4EFE6'],
    ['#F4EFE6', '#161616'], ['#333333', '#EFE7D8'],
    ['#A83232', '#FCE5E5'], ['#176B48', '#DDF4EA']]) {
    assert.ok(ratio(fg, bg) >= 4.5, fg + ' on ' + bg);
  }
  // Red verdict and green Available stay functional only.
  assert.ok(index.includes('.stamp,.verdict-stamp.edited,.verdict-stamp.generated{background:#A83232'));
  assert.ok(index.includes('.soon.live{color:#176B48}'));
});
