// Mobile pricing slider + compact mobile footer (Jan 2 2027).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('homepage mobile pricing: tabs, snap slider, dots, Growth default', () => {
  const html = read('index.html');
  assert.strictEqual((html.match(/data-plan-tab-home=/g) || []).length, 4);
  assert.strictEqual((html.match(/data-plan-card-home=/g) || []).length, 4);
  assert.strictEqual((html.match(/data-plan-dot-home=/g) || []).length, 4);
  assert.ok(html.includes('data-plan-tab-home="growth">Growth') ||
    html.includes('aria-selected="true" data-plan-tab-home="growth"'));
  assert.ok(html.includes('.price-grid{display:flex;overflow-x:auto;scroll-snap-type:x mandatory'));
  assert.ok(html.includes('.price{flex:0 0 84vw;scroll-snap-align:center}'),
    'card snap-centered with balanced peek both sides');
  assert.ok(html.includes('padding:6px 8vw 18px'), 'centered peek padding');
  assert.ok(html.includes('(track.clientWidth-card.offsetWidth)/2'), 'JS centers card');
  assert.ok(!html.includes('card.offsetLeft-16'), 'no left-aligned scroll math');
  assert.ok(html.includes("go('growth',false)"), 'Growth visible first on mobile');
  assert.ok(html.includes("e.key==='ArrowRight'"), 'keyboard tabs');
  assert.ok(html.includes('role="tablist" aria-label="Choose a plan"'));
  // Desktop grid untouched.
  assert.ok(html.includes('.price-grid{display:grid;grid-template-columns:repeat(4,1fr)'));
  assert.ok(html.includes('.plan-tabs-home,.plan-dots{display:none}'));
});

test('plans mobile pricing: tabs, snap slider, dots, Growth default', () => {
  const html = read('plans.html');
  assert.strictEqual((html.match(/data-plan-tab=/g) || []).length, 4);
  assert.strictEqual((html.match(/data-plan-dot=/g) || []).length, 4);
  assert.ok(html.includes('.mobile-plans{display:flex;overflow-x:auto;scroll-snap-type:x mandatory'));
  assert.ok(html.includes('.mobile-plan{display:block;flex:0 0 84vw;scroll-snap-align:center}'),
    'card snap-centered with balanced peek both sides');
  assert.ok(html.includes('padding:6px 8vw 18px'), 'centered peek padding');
  assert.ok(html.includes('(track.clientWidth - card.offsetWidth) / 2'), 'JS centers card');
  assert.ok(!html.includes('card.offsetLeft - 20'), 'no left-aligned scroll math');
  assert.ok(html.includes('go("growth", false)'), 'Growth visible first on mobile');
  assert.ok(html.includes('e.key === "ArrowRight"'), 'keyboard tabs');
  assert.ok(html.includes('.mobile-plans{display:none}'), 'desktop table preserved');
});

test('compact mobile footer on public pages, desktop preserved', () => {
  for (const f of ['index.html', 'about.html']) {
    const html = read(f);
    assert.ok(html.includes('.footer-grid{grid-template-columns:1fr 1fr;gap:24px 20px;margin-bottom:24px}'), f);
    assert.ok(html.includes('footer li a{padding:8px 0}'), f + ' tap targets');
    assert.ok(html.includes('.footer-grid{display:grid;grid-template-columns:1.6fr 1fr 1fr 1fr 1fr'),
      f + ' desktop footer preserved');
  }
  const plans = read('plans.html');
  assert.ok(plans.includes('.footer-links{display:grid;grid-template-columns:1fr 1fr'));
  for (const f of ['privacy.html', 'terms.html', 'refunds.html']) {
    assert.ok(read(f).includes('footer{margin-top:28px;padding:18px 20px 20px}'), f);
  }
});

test('mobile tightening: shorter rhythm, readable type preserved', () => {
  const html = read('index.html');
  for (const rule of ['--section-y-mobile:40px', '--card-gap:10px',
    '.row-item,.step{padding:22px 20px;gap:10px}',
    '.faq-q{min-height:56px;padding:16px 18px;font-size:17px}',
    '.final-cta{padding:48px 0 44px}']) {
    assert.ok(html.includes(rule), rule);
  }
  // Desktop rhythm unchanged.
  assert.ok(html.includes(':root{--section-y:80px;--section-y-mobile:56px'));
});

test('mobile content sections: compact stacked, no horizontal sliders', () => {
  const html = read('index.html');
  for (const rule of ['--section-y-mobile:32px',
    '.rows,.steps,.crm-list{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;margin:0;padding:0}',
    '.privacy-grid,.channels-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:0;padding:0}',
    '.trust-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px;margin-top:16px;padding-top:16px}',
    '.console-photo{aspect-ratio:16/9}',
    '#checker .drop{min-height:164px;padding:24px 18px}']) {
    assert.ok(html.includes(rule), rule);
  }
  // Pricing is the only horizontal slider left on the homepage.
  assert.strictEqual((html.match(/overflow-x:auto/g) || []).length, 1);
  assert.ok(!html.includes('flex:0 0 84%;scroll-snap-align:start'));
  assert.ok(!html.includes('flex:0 0 72%;scroll-snap-align:start'));
});

test('much shorter mobile footer: brand row, essential links inline, secondary hidden', () => {
  for (const f of ['index.html', 'about.html']) {
    const html = read(f);
    for (const rule of ['.footer-grid{display:block;margin-bottom:14px}',
      '.footer-brand{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:8px}',
      '.footer-grid>div:nth-child(3),.footer-grid>div:nth-child(4){display:none}',
      'footer h4{display:none}',
      'footer ul{display:flex;flex-wrap:wrap;gap:0 18px}',
      'footer li a{padding:9px 0;font-size:14px}',
      '.footer-base{padding-top:12px;gap:4px 14px;font-size:12.5px}']) {
      assert.ok(html.includes(rule), f + ' ' + rule);
    }
    // Deep olive footer preserved, desktop grid preserved.
    assert.ok(html.includes('linear-gradient(180deg,#2F3A24,#232B1B)'), f + ' olive footer');
    assert.ok(html.includes('.footer-grid{display:grid;grid-template-columns:1.6fr 1fr 1fr 1fr 1fr'),
      f + ' desktop footer preserved');
  }
  const plans = read('plans.html');
  assert.ok(plans.includes('.footer-links{display:flex;flex-wrap:wrap;gap:0 18px;width:auto}'));
  assert.ok(plans.includes('.footer-links a{padding:9px 0;font-size:14px}'));
  assert.ok(plans.includes('footer{background:linear-gradient(180deg,#2F3A24,#232B1B)'), 'plans olive footer');
});
