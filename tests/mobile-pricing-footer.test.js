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
    // White editorial footer preserved, desktop grid preserved.
    assert.ok(html.includes('footer{background:var(--paper)'), f + ' white footer');
    assert.ok(html.includes('.footer-grid{display:grid;grid-template-columns:1.6fr 1fr 1fr 1fr 1fr'),
      f + ' desktop footer preserved');
  }
  const plans = read('plans.html');
  assert.ok(plans.includes('.footer-links{display:flex;flex-wrap:wrap;gap:0 18px;width:auto}'));
  assert.ok(plans.includes('.footer-links a{padding:9px 0;font-size:14px}'));
  assert.ok(plans.includes('footer{background:var(--paper)'), 'plans white footer');
});

test('mobile scale/density: smaller phone hierarchy, readable body, desktop preserved', () => {
  const html = read('index.html');
  for (const rule of ['/* Mobile scale/density (Jan 2 2027)',
    'body{font-size:15.5px;line-height:1.55}',
    '.hero{padding:88px 0 36px}',
    '.hero h1{font-size:34px;line-height:1.04;margin:16px auto 14px}',
    '.hero .sub{font-size:15.5px;line-height:1.55;margin-bottom:20px}',
    '.btn{min-height:46px;padding:11px 18px;font-size:15px}',
    '.console-photo{aspect-ratio:16/10;border-radius:12px}',
    'section{padding:40px 0}',
    '.sec-head h2,.sec-head-compact h2{font-size:28px;line-height:1.08}',
    '.row-item h3,.crm-row h3{font-size:19px;line-height:1.2}',
    '#checker .drop{min-height:132px;padding:20px 16px;border-radius:16px}',
    '#checker .report-card .result-photo img{height:160px;max-height:160px}',
    '.plan-tab-home{min-height:40px;padding:8px 4px;font-size:13.5px}',
    '.price .amt{font-size:36px}',
    '.final-cta h2{font-size:30px;line-height:1.08}']) {
    assert.ok(html.includes(rule), rule);
  }
  // Desktop editorial scale above the mobile block is untouched.
  assert.ok(html.includes('.hero h1{max-width:980px;margin:26px auto 24px;font-size:clamp(56px,7vw,88px)'));
  assert.ok(html.includes('section{padding:88px 0}'));
  const plans = read('plans.html');
  for (const rule of ['h1{font-size:30px;line-height:1.08}',
    '.mobile-plan .plan-price{font-size:34px;margin-top:6px}',
    '.mobile-features li{padding:8px 0;font-size:14.5px;gap:14px}']) {
    assert.ok(plans.includes(rule), 'plans ' + rule);
  }
  const about = read('about.html');
  for (const rule of ['h1{font-size:32px;line-height:1.08;margin-top:14px}',
    '.story-copy{font-size:16px;line-height:1.6}',
    '.vision p{font-size:21px;line-height:1.35;margin-top:12px}']) {
    assert.ok(about.includes(rule), 'about ' + rule);
  }
});

test('clean SaaS cards, not editorial hairlines; smaller footer wordmark', () => {
  const html = read('index.html');
  for (const rule of ['/* Clean SaaS cards, not editorial (Jan 2 2027)',
    '.trust-block{background:var(--paper);border:1px solid var(--hairline);border-radius:16px;padding:20px',
    '.row-item,.crm-row{background:var(--paper);border:1px solid var(--hairline);border-radius:18px;padding:28px',
    '#how .step{background:var(--paper);border:1px solid var(--hairline);border-radius:18px;padding:28px',
    '.channel-card{background:var(--cream-3);border:1px solid var(--hairline);border-radius:18px;padding:26px',
    '.privacy-card{background:var(--paper);border:1px solid var(--hairline);border-radius:18px;padding:26px',
    '.faq-item{background:var(--cream-3);border:1px solid var(--hairline);border-radius:16px',
    '.row-item .kicker{display:inline-flex;align-items:center;background:var(--cream)',
    'footer .brand-name{font-size:28px}',
    '.row-item,.crm-row,#how .step,#how .step:first-child{padding:18px;border-radius:16px}',
    'footer .brand-name{font-size:22px}']) {
    assert.ok(html.includes(rule), rule);
  }
  // Pricing remains the only horizontal slider; centered Growth preserved.
  assert.strictEqual((html.match(/overflow-x:auto/g) || []).length, 1);
  assert.ok(html.includes('.price{flex:0 0 84vw;scroll-snap-align:center}'));
  for (const f of ['plans.html', 'about.html']) {
    const page = read(f);
    assert.ok(page.includes('/* Clean SaaS cards, not editorial (Jan 2 2027). */'), f);
    assert.ok(page.includes('footer .brand-name{font-size:28px}'), f + ' footer wordmark');
    assert.ok(page.includes('footer .brand-name{font-size:22px}'), f + ' mobile footer wordmark');
  }
  assert.ok(read('about.html').includes('.belief{background:var(--paper);border:1px solid var(--hairline);border-radius:18px;padding:26px'));
});

test('estimator moved to its own page, homepage keeps compact teaser', () => {
  const html = read('index.html');
  const estimator = read('estimator.html');
  assert.ok(html.includes('class="estimator-teaser reveal"'));
  assert.ok(html.includes('href="/estimator">Open the estimator</a>'));
  assert.ok(html.includes('<li><a href="/estimator">Estimator</a></li>'));
  assert.ok(!html.includes('id="claims"'), 'calculator sliders off homepage');
  assert.ok(!html.includes('id="at-risk"'), 'calculator output off homepage');
  for (const id of ['claims', 'avg', 'pct', 'confirmed', 'at-risk',
    'flagged-count', 'confirmed-count', 'plan-cost', 'net-roi', 'econ-note']) {
    assert.ok(estimator.includes('id="' + id + '"'), id);
  }
  assert.ok(estimator.includes('<link rel="canonical" href="https://nautiluscx.com/estimator">'));
  assert.ok(estimator.includes('property="og:url" content="https://nautiluscx.com/estimator"'));
  assert.ok(estimator.includes('href="/plans">Compare plans</a>'));
  assert.ok(estimator.includes('h1{font-size:32px;line-height:1.08}'), 'mobile smaller');
  const server = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server.includes("'/estimator': 'estimator.html'"), 'route');
  assert.ok(server.includes("['/estimator', 'estimator.html']"), 'sitemap');
});

test('mobile Growth card lists inherited Starter features explicitly', () => {
  const html = read('index.html');
  const growth = html.slice(html.indexOf('data-plan-card-home="growth"'),
    html.indexOf('data-plan-card-home="scale"'));
  for (const line of ['Verdict notes inside your help desk tickets',
    'Custom reply drafts in your voice', 'API access', '25 team seats',
    'Dashboard with your scan history', 'Email support']) {
    assert.ok(growth.includes(line), line);
  }
  assert.ok(!growth.includes('Everything in Starter'));
  const plans = read('plans.html');
  assert.ok(plans.includes('help desk verdict notes, API access, custom reply drafts in your voice, and dashboard scan history'));
  assert.ok(plans.includes('<span>Help desk verdict notes</span>'));
  assert.ok(plans.includes('<span>Custom reply drafts in your voice</span>'));
});

test('mobile FAQ: all closed compact dropdown rows, one open at a time', () => {
  const html = read('index.html');
  assert.strictEqual((html.match(/class="faq-item reveal"/g) || []).length, 8);
  assert.ok(!html.includes('class="faq-item open"'), 'all closed by default');
  assert.strictEqual((html.match(/aria-expanded="false"/g) || []).length >= 8, true);
  for (const rule of ['/* Mobile FAQ dropdowns (Jan 2 2027)',
    '.faq-q{min-height:48px;padding:12px 14px;font-size:15.5px;line-height:1.3;gap:12px}',
    '.faq-a{padding:0 14px 14px;font-size:14.5px;line-height:1.55}',
    'document.querySelectorAll(".faq-item.open")']) {
    assert.ok(html.includes(rule), rule);
  }
});
