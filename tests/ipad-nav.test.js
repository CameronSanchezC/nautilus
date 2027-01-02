// iPad header nav: fewer links, labels never wrap/stack (Jan 1 2027).
// Run: node --test tests/ipad-nav.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function mainNav(html) {
  const m = html.match(/<nav class="main"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(m, 'main nav present');
  return m[1];
}

for (const page of ['public/index.html', 'public/about.html', 'public/plans.html']) {
  test(`${page}: main nav is four one-line links`, () => {
    const html = read(page);
    const nav = mainNav(html);
    const links = nav.match(/<a [^>]*>[^<]+<\/a>/g) || [];
    assert.strictEqual(links.length, 4, links.join(' '));
    for (const label of ['How it works', 'Pricing', 'About', 'FAQ']) {
      assert.ok(nav.includes(`>${label}</a>`), label);
    }
    // Crowding links stay out of the header (footer/mobile keep them).
    for (const label of ['The problem', 'Use cases', 'Integrations', 'Compare plans']) {
      assert.ok(!nav.includes(`>${label}</a>`), label);
    }
    // Labels and CTA never wrap onto two lines.
    assert.ok(html.includes('nav.main a,.header-cta a,.header-cta .btn{white-space:nowrap;flex-shrink:0}'));
    assert.ok(html.includes('.header-in{flex-wrap:nowrap}'));
    // iPad band tightens gaps instead of stacking.
    assert.ok(html.includes('@media(max-width:1180px) and (min-width:901px)'));
  });
}

test('landing mobile menu keeps the removed destinations', () => {
  const html = read('public/index.html');
  const menu = html.split('id="mobile-menu"')[1].split('</nav>')[0];
  for (const label of ['The problem', 'Integrations', 'Compare plans']) {
    assert.ok(menu.includes(`>${label}</a>`), label);
  }
});

test('hero is two rows, console below copy, cannot overlap', () => {
  const html = read('public/index.html');
  assert.ok(html.includes('.hero-grid{grid-template-columns:minmax(0,1fr);gap:44px;align-items:start}'));
  assert.ok(html.includes('.hero-copy{width:100%;max-width:none}'));
  assert.ok(html.includes('.console{min-width:0;width:100%;max-width:none}'));
  assert.ok(html.includes('.hero-grid>*{min-width:0}'));
  assert.ok(!html.includes('monospace'), 'no mono label font on landing');
});

test('trust card is a full-width row below the hero grid', () => {
  const html = read('public/index.html');
  const gridEnd = html.indexOf('See how it works');
  const trust = html.indexOf('<div class="trust-card reveal">');
  assert.ok(trust > gridEnd, 'trust card after console/grid');
  assert.ok(!html.slice(html.indexOf('class="hero-copy"'), html.indexOf('class="console reveal"')).includes('trust-card'));
  assert.ok(html.includes('.trust-grid{grid-template-columns:repeat(4,minmax(0,1fr))}'));
  assert.ok(!html.includes('Same claim flow for customers'));
});

test('redundant walkthrough report panel is gone', () => {
  const html = read('public/index.html');
  for (const gone of ['class="walk reveal"', '.walk-photo', '.walk-evidence',
    '.walk-result', 'Example Nautilus result']) {
    assert.ok(!html.includes(gone), gone);
  }
  assert.ok(html.includes('#how{padding-bottom:56px}'));
  assert.ok(html.includes('#demo{padding-top:56px}'));
});

test('console photo cannot overflow its column on wide tablet', () => {
  const html = read('public/index.html');
  // min-height + aspect-ratio would force a 307px min width, wider than the
  // photo column at 1181-1400px, spilling over the verdict text.
  assert.ok(!html.includes('.console-photo{min-height:230px'));
  assert.ok(html.includes('.console-photo{position:relative;width:100%;max-width:100%;min-width:0;min-height:0;aspect-ratio:4/3;'));
  assert.ok(html.includes('.console-main>*{min-width:0}'));
});

test('demo columns are balanced matched cards', () => {
  const html = read('public/index.html');
  assert.ok(html.includes('<div class="verdict-col">'));
  assert.ok(html.includes('#checker .verdict-col{display:flex;flex-direction:column;min-height:100%;'));
  assert.ok(html.includes('#checker .verdict-box{flex:1;display:flex;flex-direction:column;min-height:0;'));
  assert.ok(html.includes('#checker .verdict-box .placeholder{flex:1;min-height:330px;padding:0}'));
});

test('use-case rows are balanced and vertically centered', () => {
  const html = read('public/index.html');
  assert.ok(html.includes('.row-item{align-items:center;grid-template-columns:200px minmax(0,1.1fr) minmax(0,1fr);gap:36px;padding:32px 34px}'));
  assert.ok(html.includes('.row-item .kicker,.row-item p{padding-top:0}'));
});

test('Available has a glowing live dot', () => {
  const html = read('public/index.html');
  assert.ok(html.includes('.soon.live::before{width:8px;height:8px;background:#2E9E63;'));
  assert.ok(html.includes('animation:availableGlow 2.2s ease-in-out infinite'));
  assert.strictEqual((html.match(/class="soon live">Available</g) || []).length, 2);
});

test('hero reveal and hover lift add excitement without trapping motion', () => {
  const html = read('public/index.html');
  assert.ok(html.includes('@keyframes heroReveal{from{opacity:0;transform:translateY(22px)}'));
  assert.ok(html.includes('.hero-copy>*{animation:heroReveal .72s var(--ease) backwards}'));
  assert.ok(html.includes('.hero-copy>*:nth-child(4){animation-delay:.24s}'));
  assert.ok(html.includes('.hero .console{animation:heroCardReveal .82s var(--ease) .28s backwards}'));
  assert.ok(html.includes('.hero .trust-card{animation:heroCardReveal .82s var(--ease) .42s backwards}'));
  // Hover lift only where hover is real, never on touch.
  assert.ok(html.includes('@media(hover:hover) and (pointer:fine)'));
  assert.ok(html.includes('.btn:hover:not([disabled]):not(:disabled){transform:translateY(-2px);'));
  assert.ok(html.includes('.console:hover,.trust-card:hover{transform:translateY(-5px);'));
  assert.ok(html.includes('.channel-card:hover,.row-item:hover,.step:hover,.crm-row:hover,.privacy-card:hover,.faq-item:hover{transform:translateY(-4px)}'));
  // Reduced motion turns the whole layer off.
  assert.ok(html.includes('.hero-copy>*,.hero .console,.hero .trust-card{animation:none}'));
});
