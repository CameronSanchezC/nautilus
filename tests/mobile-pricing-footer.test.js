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
  assert.ok(html.includes('.price{flex:0 0 86%;scroll-snap-align:start}'),
    'one card with next-card peek');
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
  assert.ok(html.includes('.mobile-plan{display:block;flex:0 0 88%;scroll-snap-align:start}'));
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
    assert.ok(read(f).includes('footer{margin-top:36px;padding:22px 20px 26px}'), f);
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

test('mobile scroll cut: snap rows replace tall stacks', () => {
  const html = read('index.html');
  for (const rule of ['--section-y-mobile:32px',
    '.rows,.steps,.crm-list,.privacy-grid,.channels-grid{',
    'scroll-snap-type:x mandatory',
    '.row-item,.step,.crm-row,.privacy-card,.channel-card{flex:0 0 84%;scroll-snap-align:start}',
    '.console-photo{aspect-ratio:16/9}',
    '#checker .drop{min-height:164px;padding:24px 18px}']) {
    assert.ok(html.includes(rule), rule);
  }
});
