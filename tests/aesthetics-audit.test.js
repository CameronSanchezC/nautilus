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
    '<img src="/assets/black-hoodie-concrete-claim-photo-v3.jpg" alt="Customer photo of a black hoodie with loose stitching at the pocket seam on concrete"',
    '.console-photo img{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:cover;object-position:center 55%}',
    '.console-verdict .stamp{color:#FFFFFF;background:#A83232;border-color:#A83232;padding:7px 15px;font-size:13px;box-shadow:0 6px 16px rgba(168,50,50,.28)}',
    '.stamp,.verdict-stamp.edited,.verdict-stamp.generated{background:#A83232;color:#FFFFFF;border-color:#A83232',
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
  assert.ok(plans.includes('.growth-col{background:#E6DFD0}'));
  assert.ok(plans.includes('.group-row th{font-size:13px;letter-spacing:.01em;text-transform:none'));
});

test('legal pages use sans display type and sentence-case labels', () => {
  for (const name of ['privacy.html', 'terms.html', 'refunds.html']) {
    const html = read(name);
    assert.ok(html.includes('h1{font-family:var(--sans);font-weight:600;font-size:44px'), name);
    assert.ok(html.includes('.toc h2{font-size:13px;letter-spacing:.01em;text-transform:none}'), name);
  }
});

test('top 4: black hoodie, no Live demo nav, flow order, label floor', () => {
  const html = read('index.html');
  assert.ok(!html.includes('cream hoodie'), 'no cream hoodie copy left');
  assert.ok(html.includes('og:image:alt" content="Customer claim photo of a black hoodie with loose stitching on concrete'));
  const header = html.slice(html.indexOf('<header>'), html.indexOf('</header>'));
  assert.ok(!header.includes('Live demo'), 'Live demo out of header and mobile menu');
  for (const label of ['How it works', 'Pricing', 'About', 'FAQ', 'Log in', 'Start free']) {
    assert.ok(header.includes(label), label);
  }
  const order = ['<div class="trust-card reveal">', 'id="problem"', 'id="how"', 'id="demo"',
    'Works where claims land', 'id="crm"', 'id="use-cases"', 'id="economics"',
    'id="pricing"', 'id="privacy"', 'id="faq"', '<div class="final-cta seam"'];
  const at = order.map((m) => html.indexOf(m));
  assert.ok(at.every((v) => v >= 0), order.join(','));
  assert.deepStrictEqual([...at].sort((a, b) => a - b), at, 'section order');
  assert.ok(html.includes('Available'), 'available glow copy kept');
  for (const rule of [
    '.console-frame span{font-size:12.5px;font-weight:600}',
    '.evidence-title,.next-step .lbl{font-size:12.5px;font-weight:700;color:#595959}',
    '.verdict-stamp{font-size:12.5px;font-weight:700}',
    '.price .tier{font-size:13px;color:#595959}',
    '.slider-meta{font-size:12.5px;font-weight:600;color:#DDD6C6}',
    '.trust-block p,.channel-card p{font-size:15px;color:#595959}',
    '.footer-base{font-size:14px;color:#DDD6C6}',
  ]) assert.ok(html.includes(rule), rule);
});


test('score hierarchy: one glowing black 85, no duplicate pill', () => {
  const html = read('index.html');
  assert.ok(!html.includes('console-risk'), 'duplicate pill class gone');
  assert.ok(!html.includes('Risk 85'), 'duplicate Risk 85 copy gone');
  assert.ok(html.includes('<span class="vc-risk"><strong>85</strong>risk score / 100</span>'));
  for (const rule of [
    '.console-verdict .vc-top{gap:14px}',
    '.console-verdict .vc-risk{display:inline-flex;align-items:baseline;gap:6px;font-size:14px;line-height:1;color:#595959}',
    '.console-verdict .vc-risk strong{font-size:34px;line-height:1;font-weight:700;letter-spacing:-.03em;color:#161616;margin-right:0;text-shadow:0 0 10px rgba(91,107,63,.38),0 0 22px rgba(91,107,63,.28),0 1px 0 rgba(255,255,255,.65)}',
    '.console-verdict .stamp{color:#FFFFFF;background:#A83232;border-color:#A83232;padding:7px 15px;font-size:13px;box-shadow:0 6px 16px rgba(168,50,50,.28)}',
    'black-hoodie-concrete-claim-photo-v3.jpg',
  ]) assert.ok(html.includes(rule), rule);
});

test('demo report: cream card, verdict once, separated risk meter', () => {
  const html = read('index.html');
  for (const rule of [
    '#checker .report-card{flex:1;width:100%;background:linear-gradient(180deg,#F8F2E7,#F4EFE6);color:#161616;border:1px solid rgba(91,107,63,.55);border-radius:20px;padding:22px;box-shadow:0 0 0 1px rgba(22,22,22,.16),0 0 30px rgba(91,107,63,.24)',
    '#checker .report-card .result-photo img{width:100%;height:230px;max-height:230px;object-fit:contain;background:#EFE7D8}',
    '#checker .report-card .result-photo figcaption{background:transparent;padding:10px 0 0}',
    '#checker .report-card .result-photo-actions button{border-radius:9px;',
    '.report-top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}',
    '#checker .report-card .verdict-stamp{margin:0;padding:8px 14px;border-radius:999px;font-size:13px;line-height:1.2}',
    '#checker .report-card .risk .num{font-size:52px;line-height:.95;font-weight:700;letter-spacing:-.04em;color:#161616;text-shadow:0 0 10px rgba(91,107,63,.38)',
    '.risk-track{position:relative;height:10px;border-radius:999px;background:linear-gradient(90deg,#D8C7AE,#5B6B3F 58%,#A83232)',
    '.risk-scale{display:flex;justify-content:space-between;gap:16px;margin-top:9px;font-size:12.5px;font-weight:600;color:#595959}',
    '#checker .report-card .evidence-list li{background:transparent;border:none;border-top:1px solid #E6DFD0;',
    '#checker .report-card .copy-reply{border-radius:9px;',
    "'<article class=\"report-card\" aria-label=\"Scan report: ' + esc(label) + '\">'",
    "'<div class=\"report-top\"><h3 class=\"verdict-stamp ' + stamp + '\">' + esc(label) + '</h3>'",
    'role="meter" aria-label="Risk score" aria-valuemin="0" aria-valuemax="100" aria-valuenow="',
    '<span>Low risk</span><span>High risk</span>',
    'var card = $("verdict-box").querySelector(".report-card");',
    '(card || $("verdict-box")).prepend(figure);',
    'black-hoodie-concrete-claim-photo-v3.jpg',
  ]) assert.ok(html.includes(rule), rule);
  assert.ok(!html.includes("'<div class=\"verdict-label\">' + esc(label)"),
    'demo verdict is not duplicated as pill plus heading');
  assert.ok(!html.includes('Risk 85'), 'hero duplicate pill stays gone');
  assert.ok(html.includes('<span class="vc-risk"><strong>85</strong>risk score / 100</span>'));
});

test('no redundant walkthrough report between how and demo', () => {
  const html = read('index.html');
  for (const gone of ['class="walk reveal"', 'Example Nautilus result',
    'Hoodie arrived with a torn seam', 'walk-claim', 'walk-result',
    'walk-photo']) {
    assert.ok(!html.includes(gone), gone);
  }
  const how = html.slice(html.indexOf('id="how"'), html.indexOf('id="demo"'));
  for (const kept of ['We show our work. Then you decide.',
    'Customer submits a photo', 'Nautilus analyzes the image',
    'Agent reviews the report']) assert.ok(how.includes(kept), kept);
  assert.ok(html.includes('#how{padding-bottom:56px}'));
  assert.ok(html.includes('#demo{padding-top:56px}'));
});

test('free scan wording replaces Live demo on public pages', () => {
  for (const name of ['index.html', 'about.html', 'plans.html', 'privacy.html',
    'terms.html', 'refunds.html']) {
    assert.ok(!/live demo/i.test(read(name)), name);
  }
  const html = read('index.html');
  assert.ok(html.includes('<li><a href="#demo">Try a free scan</a></li>'));
  assert.ok(html.includes('You can try 2 scans a day on this page with a work email, no account.'));
  assert.ok(html.includes('How do scans on this page and Free scans differ?'));
  assert.ok(read('about.html').includes('<a href="/#demo">Try a free scan</a>'));
  assert.ok(read('plans.html').includes('<a href="/#demo">Try a free scan</a>'));
  assert.ok(read('plans.html').includes('You can try 2 scans a day with a work email.'));
});

test('use-case and problem rows share one consistent 3-column structure', () => {
  const html = read('index.html');
  const rows = [...html.matchAll(/<div class="row-item reveal">([\s\S]*?)<\/div>(?=\s*<div class="row-item|\s*<\/div>)/g)];
  assert.strictEqual(rows.length, 7, '3 problem rows + 4 use-case rows');
  for (const [, inner] of rows) {
    assert.match(inner, /^<div class="kicker">[^<]+<\/div><h3>[^<]+<\/h3><p>[\s\S]+<\/p>$/,
      'every row is kicker + h3 + p, no mismatched tags: ' + inner.slice(0, 80));
  }
  assert.ok(!html.includes('home goods</h3>'), 'Electronics kicker closes with </div>');
  for (const rule of [
    '.row-item{align-items:center;grid-template-columns:200px minmax(0,1.1fr) minmax(0,1fr);gap:36px;padding:32px 34px}',
    '.row-item>*{min-width:0}',
    '@media(max-width:1180px){.row-item{grid-template-columns:180px minmax(0,1.05fr) minmax(0,1fr);gap:28px;padding:30px 28px}}',
    '.row-item{grid-template-columns:minmax(0,1fr);gap:10px;padding:26px 22px;align-items:start}',
  ]) assert.ok(html.includes(rule), rule);
});

test('scanning state is simple: heading, timer, one bar, no step cards', () => {
  const html = read('index.html');
  for (const gone of ['Reading the photo', 'Scanning the words', 'Looking for edits',
    'Checking consistency', 'scan-steps', 'scan-dot', 'scanPulse']) {
    assert.ok(!html.includes(gone), gone);
  }
  for (const kept of ['Scanning your photo', 'scan-time', 'role="progressbar"',
    'aria-live="polite"', 'scanning .scan-line',
    '@media(prefers-reduced-motion:reduce){.scanning .scan-line{animation:none;top:50%}']) {
    assert.ok(html.includes(kept), kept);
  }
});

test('demo nesting flattened: one surface per side, divider rows', () => {
  const html = read('index.html');
  for (const rule of [
    '#demo .panel{background:transparent;border:none;box-shadow:none;padding:0;border-radius:0;overflow:visible}',
    '#checker .verdict-col{background:transparent;border:none;box-shadow:none;padding:0}',
    '#checker .verdict-box{background:transparent;border:none;box-shadow:none;padding:0}',
    '#checker .report-card .result-photo{border:none;border-radius:0;background:transparent;box-shadow:none}',
    '#checker .report-card .next-step{background:transparent;border:none;border-top:1px solid #E6DFD0;',
    '#checker .report-card .reply-box{background:transparent;border:none;border-top:1px solid #E6DFD0;',
    '.checker-card{min-width:0;max-width:100%;background:#F4EFE6;',
    '#checker .drop{position:relative;',
  ]) assert.ok(html.includes(rule), rule);
});

test('Growth card is olive ombre on homepage and plans', () => {
  const ombre = 'linear-gradient(165deg,#232B1B 0%,#2F3A24 36%,#46543A 74%,#5B6B3F 118%)';
  const html = read('index.html');
  assert.ok(html.includes('.price.featured{background:' + ombre));
  assert.ok(html.includes('0 0 34px rgba(91,107,63,.28)'));
  assert.ok(html.includes('.price.featured .btn{background:#F8F2E7;color:#161616'));
  const plans = read('plans.html');
  assert.ok(plans.includes('thead th.growth-col{background:' + ombre));
  assert.ok(plans.includes('.mobile-plan.growth{background:' + ombre));
  assert.ok(plans.includes('.growth-col{background:linear-gradient(180deg,#F1E6D2,#E6DFD0)}'));
  // Hero scan CTA matches Growth ombre; header Start free stays solid.
  assert.ok(html.includes('<a class="btn btn-dark hero-scan-cta" href="#demo">Start a free scan</a>'));
  assert.ok(html.includes('.hero-ctas .btn.hero-scan-cta{background:' + ombre + ';color:#F8F2E7'));
  assert.ok(html.includes('.hero-ctas .btn.hero-scan-cta:hover:not([disabled]){background:linear-gradient(165deg,#2F3A24'));
  assert.ok(html.includes('.hero-ctas .btn.hero-scan-cta:focus-visible{outline:3px solid rgba(91,107,63,.75)'));
  assert.ok(html.includes('.btn-primary,.btn-dark{background:#161616;color:#F4EFE6;border:1px solid #161616}'));
  assert.ok(html.includes('<a class="btn btn-primary" href="/signup">Start free</a>'));
});

test('Asher full pass: one scale, olive thread, no pricing dead space', () => {
  const html = read('index.html');
  for (const rule of [
    '/* Asher full aesthetic pass (Jan 2 2027)',
    '.sec-head h2,.sec-head-compact h2{font-size:clamp(38px,4.2vw,54px)',
    '.final-cta h2{font-size:clamp(42px,5vw,64px);max-width:820px}',
    '.row-item .kicker{color:#4C5C36;',
    '.trust-block h3 svg{color:#4C5C36}',
    '.channel-icon{color:#4C5C36}',
    '.btn{border-radius:12px;min-height:52px;padding:14px 28px}',
    '.header-cta .btn{border-radius:12px;',
    '.trust-card,.channel-card,.row-item,.step,.crm-row,.privacy-card,.price,.price.featured,.faq-item,.checker-card{border-radius:20px}',
    '#economics .econ-controls,#economics .econ-out{background:transparent;border:none;border-radius:0}',
    '.price-grid{align-items:flex-start}',
    '.price ul{flex:none}',
    '.price .btn{margin-top:22px}',
    // Preserved: pricing slider only, centered Growth, short footer, olive bottom.
    '.price{flex:0 0 84vw;scroll-snap-align:center}',
    '.footer-grid>div:nth-child(3),.footer-grid>div:nth-child(4){display:none}',
    'linear-gradient(180deg,#2F3A24,#232B1B)',
    'black-hoodie-concrete-claim-photo-v3.jpg',
  ]) assert.ok(html.includes(rule), rule);
  // Exactly one horizontal slider on the homepage: pricing.
  assert.strictEqual((html.match(/overflow-x:auto/g) || []).length, 1);
  for (const name of ['plans.html', 'about.html']) {
    assert.ok(read(name).includes('/* Asher cohesion (Jan 2 2027)'), name);
    assert.ok(read(name).includes('.btn{border-radius:12px}'), name);
  }
});
