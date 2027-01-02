// Walkthrough, risk score, ROI, privacy. Run: node --test tests/landing-improvements.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const html = read('public/index.html');

test('how it works cards flow into demo without a repeated report panel', () => {
  for (const text of [
    'We show our work. Then you decide.',
    'Customer submits a photo', 'Nautilus analyzes the image',
    'Agent reviews the report', 'Try it on a photo of your own.',
    '#how{padding-bottom:56px}', '#demo{padding-top:56px}',
  ]) assert.ok(html.includes(text), text);
  for (const gone of ['Example Nautilus result', 'Hoodie arrived with a torn seam',
    'class="walk reveal"', 'walk-claim', 'walk-result', 'walk-photo']) {
    assert.ok(!html.includes(gone), gone);
  }
  assert.ok(html.indexOf('id="how"') < html.indexOf('id="demo"'));
});

test('score is plainly called risk score on customer surfaces', () => {
  for (const rel of ['public/index.html', 'public/dashboard.html',
    'public/plans.html', 'public/privacy.html', 'public/terms.html',
    'lib/email.js']) {
    assert.ok(/risk score/i.test(read(rel)), rel);
    assert.ok(!/review priority/i.test(read(rel)), rel);
  }
  assert.ok(html.includes('does not prove fraud'));
  assert.ok(html.includes('<span>Low risk</span><span>High risk</span>'));
});

test('ROI uses flagged, confirmed, plan cost, net', () => {
  for (const id of ['confirmed', 'flagged-count', 'confirmed-count',
    'plan-cost', 'net-roi']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  assert.ok(html.includes('Potential refund exposure identified, per month'));
  assert.ok(html.includes('planPrices[plan] = dollars'));
  // Default math: 200 x 5% flagged x 50% confirmed x $60 = $300,
  // Starter $49, net $251, about 6.1x.
  assert.ok(html.includes('<div class="big" id="at-risk">$300</div>'));
  assert.ok(html.includes('Starter, $49 a month'));
  assert.ok(html.includes('$251 a month'));
});

test('verdict badges are straight', () => {
  for (const selector of ['.stamp{', '.verdict-stamp{']) {
    const start = html.indexOf(selector);
    assert.notStrictEqual(start, -1, selector);
    const rule = html.slice(start, html.indexOf('}', start));
    assert.ok(!rule.includes('rotate('), selector);
  }
});

test('privacy has its own section before FAQ', () => {
  const privacy = html.slice(html.indexOf('id="privacy"'),
    html.indexOf('id="faq"'));
  for (const text of ['Scanned. Not kept.',
    'Only damage claims', 'One AI provider', 'Account security',
    'Decision support',
    'href="/privacy"']) assert.ok(privacy.includes(text), text);
  assert.ok(html.includes('<h2>Straight answers.</h2>'));
  assert.ok(!html.includes('\u2014'));
});

test('landing non-button labels are plain text, not pills', () => {
  const rule = (selector) => {
    const start = html.indexOf(selector);
    assert.notStrictEqual(start, -1, selector);
    return html.slice(start, html.indexOf('}', start));
  };
  for (const selector of ['.soon{',
    '.live-chip{', '.row-item .kicker{', '.price .checks{',
    '.claim-label .optional{', '.slider-row .val{']) {
    const css = rule(selector);
    assert.ok(!css.includes('border-radius:999px'), selector);
    assert.ok(!css.includes('background:'), selector);
    assert.ok(!css.includes('border:'), selector);
  }
  for (const gone of ['.pop-badge{', '.never-stored{',
    '.price li .soon{']) {
    assert.ok(!html.toLowerCase().includes(gone), gone);
  }
  // Info stays, buttons and the verdict stamp keep their shape.
  for (const kept of [
    '<span class="soon live">Available</span>', 'Live estimate',
    'scans included', '<span class="stamp">Likely AI-edited</span>',
    '.btn{', '.verdict-stamp{']) {
    assert.ok(html.includes(kept), kept);
  }
  assert.ok(html.includes('.btn{border-radius:9px;font-weight:600'));
});

test('how-it-works white, economics black anchor, copy preserved', () => {
  assert.ok(html.includes('<section id="how" class="sec-off seam">'));
  assert.ok(html.includes('<h2>We show our work. Then you decide.</h2>'));
  assert.ok(html.includes('<p>Three layers of analysis. One clear report.</p>'));
  const start = html.indexOf('.sec-off{');
  assert.notStrictEqual(start, -1);
  assert.ok(html.includes('<section id="economics" class="sec-black seam">'));
  assert.ok(html.includes('<h2>Understand your potential claim exposure.</h2>'));
  const css = html.slice(start, html.indexOf('.sec-black{', start));
  for (const tone of ['#FFFFFF', '#F4EFE6', '#EFE7D8',
    '#DED0BB', '#CBB99F', '#35291F', '#5F4E3E', '#776552', '#6B4E38']) {
    assert.ok(css.includes(tone), tone);
  }
});

test('landing palette is warm cream, sand, brown, espresso, taupe, white', () => {
  assert.ok(html.includes('footer{background-color:#35291F'));
  assert.ok(html.includes('color:#CBB99F;font-size:14.5px'));
  for (const tone of ['--black:#35291F', '--ink:#35291F', '--off:#F4EFE6',
    '--cream:#F4EFE6', '--sand:#E5D8C5', '--brown:#76563F',
    '--espresso:#35291F', '--taupe:#A58A70', '--white:#FFFFFF']) assert.ok(html.includes(tone), tone);
  // no coral, green, teal, or gold anywhere on the landing page
  for (const gone of ['#c05f3c', '#c96a4a', '#d08a68', '#d98e6a', '#a85638',
    '#b85c38', '#1f7a4d', '#5cb887', '#123f42', '#2e5a5e', '#d9a94e',
    '#d4af37', '#101c2c', '#20b89a', '#f5f7fa', '#e9eef4',
    'var(--clay)', 'var(--sage)', 'var(--teal)', 'sec-warm', 'sec-teal']) {
    assert.ok(!html.toLowerCase().includes(gone), gone);
  }
});

test('section rhythm: pure white grounds, black demo and economics anchors', () => {
  for (const section of [
    '<section id="problem" class="sec-white seam" aria-label="The problem">',
    '<section id="how" class="sec-off seam">',
    '<section id="demo" class="sec-black seam">',
    '<section id="crm" class="sec-light seam">',
    '<section id="economics" class="sec-black seam">',
    '<section id="pricing" class="sec-light seam">',
    '<section id="privacy" class="sec-white seam">',
    '<section id="faq" class="sec-light seam">',
  ]) assert.ok(html.includes(section), section);
  for (const tone of ['.sec-white{background-color:#FFFFFF',
    '.sec-light{background-color:#FFFFFF',
    '.sec-off{background-color:#FFFFFF',
    '.sec-black{background-color:#35291F']) {
    assert.ok(html.includes(tone), tone);
  }
});

test('preview 12 layout: console hero, channels, no stats band', () => {
  for (const text of [
    '20 free scans',
    'class="console reveal"', 'Illustrative scan report', '<strong>85</strong>risk score / 100',
    'Photo analysis', 'Product intelligence', 'Claim verification',
    'Reply draft', 'Works where claims land',
    'Nothing changes for customers',
    '#how .steps{grid-template-columns:repeat(3,1fr)}',
    'btn btn-primary',
  ]) assert.ok(html.includes(text), text);
  // order: hero console, problem, how, demo, channels, integrations
  const order = ['class="console reveal"',
    'id="problem"', 'id="how"', 'id="demo"', 'class="channels seam"',
    'id="crm"', 'id="use-cases"', 'id="economics"', 'id="pricing"',
    'id="privacy"', 'id="faq"', 'class="final-cta seam"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(html.indexOf(order[i - 1]) < html.indexOf(order[i]),
      order[i - 1] + ' before ' + order[i]);
  }
  // demo and pricing hooks preserved; chatbot removed
  for (const kept of ['id="photo-input"', 'id="analyze-btn"',
    'id="verdict-box"', 'data-price="starter"', 'data-plan="growth"',
]) {
    assert.ok(html.includes(kept), kept);
  }
});

test('preview 12 hero contrast: no dark-on-dark or light-on-light', () => {
  const lum = (hex) => {
    const rgb = [0, 2, 4].map((i) =>
      parseInt(hex.slice(1 + i, 3 + i), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92
        : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  // Hero: ink on light organic ground, coffee eyebrow, muted labels.
  for (const [fg, bg] of [['#35291F', '#F4EFE6'], ['#35291F', '#FFFFFF'],
    ['#76563F', '#F4EFE6'], ['#35291F', '#E5D8C5'], ['#5F4E3E', '#FFFFFF'],
    ['#776552', '#FFFFFF'], ['#776552', '#F4EFE6'],
    ['#F4EFE6', '#35291F'], ['#F4EFE6', '#76563F']]) {
    assert.ok(ratio(fg, bg) >= 4.5, fg + ' on ' + bg);
  }
  assert.ok(html.includes('.hero h1{color:var(--ink)'));
  assert.ok(html.includes('background-color:#FFFFFF;padding:132px'));
  assert.ok(!html.includes('class="announce"'), 'no announcement bar');
  assert.ok(html.includes('name="theme-color" content="#FFFFFF"'));
  assert.ok(html.includes('.console{color:var(--ink);background:#F4EFE6'));
  // Mobile signup: white text only on coffee, never on btn-white.
  assert.ok(html.includes(
    '.mobile-menu .mobile-signup{background:#35291F;' +
    'border-color:#35291F;color:#F4EFE6}'));
  assert.ok(!/chatbot/i.test(html), 'chatbot removed');
});

test('top-to-bottom cohesion: one rhythm, soft seams', () => {
  for (const text of [
    '--section-y:80px', '--section-y-mobile:56px',
    'section{padding:var(--section-y) 0}',
    '.sec-head{margin-bottom:44px}',
    '#how,#crm,#privacy,#faq{border-top:1px solid #EFE7D8}',
    '.final-cta{padding:96px 0 88px;border-bottom:0}',
    'footer{padding:56px 0 36px',
    'section{padding:var(--section-y-mobile) 0}',
  ]) assert.ok(html.includes(text), text);
  assert.ok(!/chatbot/i.test(html), 'chatbot removed');
});
