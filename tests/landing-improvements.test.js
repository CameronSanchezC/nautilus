// Walkthrough, risk score, ROI, privacy. Run: node --test tests/landing-improvements.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const html = read('public/index.html');

test('walkthrough shows claim, signals, evidence, reply', () => {
  for (const text of [
    'Example Nautilus result', 'Hoodie arrived with a torn seam',
    'AI-made signs', 'Edited signs',
    'Risk score', '85 / 100', 'Reply draft',
    '85 is a risk score, not proof of fraud.',
  ]) assert.ok(html.includes(text), text);
});

test('score is plainly called risk score on customer surfaces', () => {
  for (const rel of ['public/index.html', 'public/dashboard.html',
    'public/plans.html', 'public/privacy.html', 'public/terms.html',
    'lib/email.js']) {
    assert.ok(/risk score/i.test(read(rel)), rel);
    assert.ok(!/review priority/i.test(read(rel)), rel);
  }
  assert.ok(html.includes('Risk score, not proof of fraud.'));
  assert.ok(html.includes('<span>Low risk</span><span>High risk</span>'));
});

test('ROI uses flagged, confirmed, plan cost, net', () => {
  for (const id of ['confirmed', 'flagged-count', 'confirmed-count',
    'plan-cost', 'net-roi']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  assert.ok(html.includes('Estimated refunds you could stop'));
  assert.ok(html.includes('planPrices[plan] = dollars'));
  // Default math: 200 x 5% flagged x 50% confirmed x $60 = $300,
  // Starter $49, net $251, about 6.1x.
  assert.ok(html.includes('<div class="big" id="at-risk">$300</div>'));
  assert.ok(html.includes('Starter, $49 a month'));
  assert.ok(html.includes('$251 a month'));
});

test('verdict badges are straight', () => {
  for (const selector of ['.stamp{', '.stat-risk .tag{', '.verdict-stamp{']) {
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
    'No photos stored', 'Only damage claims',
    'Evidence, not proof', 'Named processors',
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
  for (const selector of ['.stat .tag{', '.price-chip{', '.soon{',
    '.live-chip{', '.row-item .kicker{', '.price .checks{',
    '.claim-label .optional{', '.slider-row .val{']) {
    const css = rule(selector);
    assert.ok(!css.includes('border-radius:999px'), selector);
    assert.ok(!css.includes('background:'), selector);
    assert.ok(!css.includes('border:'), selector);
  }
  for (const gone of ['.pop-badge{', '.never-stored{',
    '.price li .soon{']) {
    assert.ok(!html.includes(gone), gone);
  }
  // Info stays, buttons and the verdict stamp keep their shape.
  for (const kept of ['Example verdict', 'Help desk integration and API included',
    '<span class="soon live">Available</span>', 'Live estimate',
    'scans included', '<span class="stamp">Likely AI-edited</span>',
    '.btn{', '.verdict-stamp{']) {
    assert.ok(html.includes(kept), kept);
  }
  assert.ok(rule('.btn{').includes('border-radius:999px'));
});

test('how-it-works white, economics black anchor, copy preserved', () => {
  assert.ok(html.includes('<section id="how" class="sec-off seam">'));
  assert.ok(html.includes('<h2>We show our work. Then you decide.</h2>'));
  assert.ok(html.includes('<p>Three scans. One clear verdict.</p>'));
  const start = html.indexOf('.sec-off{');
  assert.notStrictEqual(start, -1);
  assert.ok(html.includes('<section id="economics" class="sec-black seam">'));
  assert.ok(html.includes('<h2>Run your own numbers.</h2>'));
  const css = html.slice(start, html.indexOf('.sec-black{', start));
  for (const tone of ['#fff', '#ffffff', '#faf7f0', '#fdfcf9',
    '#ebe6d9', '#d2cbbc', '#918c80', '#171512', '#57534b', '#7d5a40', '#4a3423']) {
    assert.ok(css.includes(tone), tone);
  }
});

test('landing palette is black, white, Swiss coffee only', () => {
  assert.ok(html.includes('footer{background-color:#14120f'));
  assert.ok(html.includes('color:#d2cbbc;font-size:14.5px'));
  for (const tone of ['--black:#121110', '--ink:#171512', '--off:#faf7f0',
    '--coffee:#6f4e37', '--coffee-soft:#f3ede0']) assert.ok(html.includes(tone), tone);
  // no coral, green, teal, or gold anywhere on the landing page
  for (const gone of ['#c05f3c', '#c96a4a', '#d08a68', '#d98e6a', '#a85638',
    '#b85c38', '#1f7a4d', '#5cb887', '#123f42', '#2e5a5e', '#d9a94e',
    '#d4af37', 'var(--clay)', 'var(--sage)', 'var(--teal)', 'sec-warm', 'sec-teal']) {
    assert.ok(!html.includes(gone), gone);
  }
});

test('section rhythm: white and off-white, black demo and economics anchors', () => {
  for (const section of [
    '<section id="problem" class="sec-white seam">',
    '<section id="how" class="sec-off seam">',
    '<section id="demo" class="sec-black seam">',
    '<section id="crm" class="sec-light seam">',
    '<section id="economics" class="sec-black seam">',
    '<section id="pricing" class="sec-light seam">',
    '<section id="privacy" class="sec-white seam">',
    '<section id="faq" class="sec-light seam">',
  ]) assert.ok(html.includes(section), section);
  for (const tone of ['.sec-white{background-color:#fff',
    '.sec-light{background-color:#fcfaf5',
    '.sec-black{background-color:#171512']) {
    assert.ok(html.includes(tone), tone);
  }
});

test('preview 12 layout: announce, console hero, channels, coffee stats band', () => {
  for (const text of [
    'class="announce"', '20 free scans', 'Photos not kept',
    'class="console reveal"', 'Example claim', 'Risk 85',
    'Image forensics', 'Product intelligence', 'Claim verification',
    'Suggested reply', 'Works where claims land',
    'No new portal for customers', 'class="stats-band seam"',
    '.stats-band{background:linear-gradient(165deg,#7d5a40,#6f4e37',
    '#how .steps{grid-template-columns:repeat(3,1fr)}',
    'btn btn-coffee',
  ]) assert.ok(html.includes(text), text);
  // order: hero console, channels, stats band, problem, how, demo
  const order = ['class="console reveal"', 'class="channels seam"',
    'class="stats-band seam"', 'id="problem"', 'id="how"', 'id="demo"',
    'id="crm"', 'id="economics"', 'id="pricing"', 'id="privacy"',
    'id="faq"', 'class="final-cta seam"'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(html.indexOf(order[i - 1]) < html.indexOf(order[i]),
      order[i - 1] + ' before ' + order[i]);
  }
  // demo, pricing, chatbot, analytics hooks preserved
  for (const kept of ['id="photo-input"', 'id="analyze-btn"',
    'id="verdict-box"', 'data-price="starter"', 'data-plan="growth"',
    'id="chatbot-launch"', 'id="chatbot-panel"']) {
    assert.ok(html.includes(kept), kept);
  }
});
