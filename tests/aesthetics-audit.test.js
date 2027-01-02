const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

test('landing uses one balanced type scale and flow', () => {
  const html = read('index.html');
  for (const rule of [
    'h1,h2{font-weight:600;letter-spacing:-.038em}',
    '.sec-head h2{font-size:clamp(40px,4.6vw,60px);line-height:1.02}',
    '.hero .sub{font-size:20px;line-height:1.6;width:100%;max-width:none;margin-bottom:30px}',
    '.hero h1{font-size:clamp(52px,6vw,80px);line-height:1.02;width:100%;max-width:none;margin:22px 0 24px}',
    '.hero-ctas{justify-content:center}',
    '.console-photo{height:100%;min-height:420px;aspect-ratio:auto}',
    '.console-top{font-size:13px;font-weight:600;margin-bottom:22px}',
    '.channels-head .channels-label{font-size:34px;font-weight:650}',
    '#how .step h3{font-size:clamp(25px,2.2vw,30px);font-weight:600;line-height:1.15}',
    '.price.featured.reveal.in{transform:none}',
    '.faq-q{min-height:72px;padding:24px 28px;font-size:clamp(18px,2vw,21px);font-weight:550;line-height:1.3}',
    '<div class="sec-head sec-head-compact reveal"><h2>The problem</h2></div>',
    '<p class="compare-link"><a href="/plans">Compare all plans</a></p>',
  ]) assert.ok(html.includes(rule), rule);
  assert.ok(!html.includes('<p class="compare-link"><a href="/plans">Compare all plans</a>\n      <p class="pricing-note">'));
});

test('hero copy is centered and scan report shows a real product visual', () => {
  const html = read('index.html');
  for (const rule of [
    '.hero-copy{text-align:center}',
    '.hero h1{max-width:1020px;margin-left:auto;margin-right:auto;text-align:center}',
    '.hero .sub{max-width:840px;margin-left:auto;margin-right:auto;text-align:center}',
    '.console-photo::before{display:none}',
    '<img src="/assets/apparel-claim-photo.jpg" alt="Customer photo of a cream hoodie with loose stitching at the pocket seam"',
    '.console-photo img{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:cover;object-position:center 58%}',
  ]) assert.ok(html.includes(rule), rule);
  assert.ok(!html.includes('<div class="console-photo" aria-hidden="true"><span class="console-frame">'));
});

test('about and plans match landing width and heading weight', () => {
  for (const name of ['about.html', 'plans.html']) {
    const html = read(name);
    assert.ok(html.includes('.wrap{max-width:1280px;padding:0 48px}'), name);
    assert.ok(html.includes('font-weight:600'), name);
  }
  const plans = read('plans.html');
  assert.ok(plans.includes('.plan-name{font-size:13px;letter-spacing:.01em;text-transform:none'));
  assert.ok(plans.includes('.growth-col{background:#E5D8C5}'));
  assert.ok(plans.includes('.group-row th{font-size:13px;letter-spacing:.01em;text-transform:none'));
});

test('legal pages use sans display type and sentence-case labels', () => {
  for (const name of ['privacy.html', 'terms.html', 'refunds.html']) {
    const html = read(name);
    assert.ok(html.includes('h1{font-family:var(--sans);font-weight:600;font-size:44px'), name);
    assert.ok(html.includes('.toc h2{font-size:13px;letter-spacing:.01em;text-transform:none}'), name);
  }
});
