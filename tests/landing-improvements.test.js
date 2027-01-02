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

test('how-it-works and economics are light Swiss coffee, copy preserved', () => {
  assert.ok(html.includes('<section id="how" class="sec-warm seam">'));
  assert.ok(html.includes('<h2>We show our work. Then you decide.</h2>'));
  assert.ok(html.includes('<p>Three scans. One clear verdict.</p>'));
  const start = html.indexOf('.sec-warm{');
  assert.notStrictEqual(start, -1);
  assert.ok(html.includes('<section id="economics" class="sec-warm sec-white seam">'));
  assert.ok(html.includes('<h2>Run your own numbers.</h2>'));
  assert.ok(!html.includes('class="sec-teal seam"'));
  const css = html.slice(start, html.indexOf('.sec-black{', start));
  for (const tone of ['#fff', '#fffdf9', '#fbf7ef', '#f6efe3', '#fdfaf4',
    '#e6dac7', '#ddd0ba', '#a08e76', '#241a13', '#574638']) {
    assert.ok(css.includes(tone), tone);
  }
  for (const gone of ['#0e383c', '#16474b', '#0a2b2e', '#1f7a4d',
    '#5cb887', '#d9a94e', '#0c2226', '#0a2428', '#6f9a91', '#7fc4d8',
    '#2b211a', '#18120e', '#100c09',
    'rgba(46,90,94', 'var(--sage)', 'var(--teal)', 'var(--green)']) {
    assert.ok(!css.includes(gone), gone);
  }
});

test('landing palette is Swiss coffee: footer stone/cream, no green/teal/gold', () => {
  assert.ok(html.includes('footer{background-color:#1d140e'));
  assert.ok(html.includes('color:#cbbda6;font-size:14.5px'));
  assert.ok(html.includes('.footer-brand p{margin-top:18px;max-width:310px;color:#cbbda6'));
  assert.ok(html.includes('color:#a08e76}'));
  for (const gone of ['#9db8b0', '#8fa8a1', '#b9cdc5', '#05090b', '#123f42',
    '#2e5a5e', '#1f7a4d', '#5cb887', '#9fe0bb', '#256d8a', '#7fc4d8',
    '#d9a94e', 'rgba(46,90,94', 'rgba(157,184,176', 'var(--sage)',
    'var(--teal)', 'var(--green)', 'var(--sky)', 'sec-teal']) {
    assert.ok(!html.includes(gone), gone);
  }
  for (const tone of ['--coffee:#3a2a1e', '--taupe:#b7a284', '--off:#f6efe3',
    '--ink:#241a13']) assert.ok(html.includes(tone), tone);
});


test('modern organic rhythm balances white, cream, and coffee', () => {
  for (const section of [
    '<section id="problem" class="sec-white seam">',
    '<section id="how" class="sec-warm seam">',
    '<section id="demo" class="sec-black seam">',
    '<section id="crm" class="sec-light seam">',
    '<section id="economics" class="sec-warm sec-white seam">',
    '<section id="pricing" class="sec-light seam">',
    '<section id="privacy" class="sec-white seam">',
    '<section id="faq" class="sec-light seam">',
  ]) assert.ok(html.includes(section), section);
  for (const tone of ['--cream:#fbf7ef', '--paper:#fffdf9',
    '.sec-white{background-color:#fff', '.stat-free{background:linear-gradient(165deg,#fffdf9',
    '.verdict-card{margin-top:36px;max-width:520px;background:rgba(255,253,249,.94)']) {
    assert.ok(html.includes(tone), tone);
  }
  for (const gone of ['#e2ece7', '#cfddd7', '#d7e2de', '#c9dbd4',
    '#d4ddd7', '#f1f6f3', '#c4d2ca']) {
    assert.ok(!html.includes(gone), gone);
  }
});
