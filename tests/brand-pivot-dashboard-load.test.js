// Brand pivot + dashboard scans decoupling.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('title and taglines say for e-commerce brands', () => {
  const index = read('public/index.html');
  assert.ok(index.includes('<title>Nautilus | For e-commerce brands</title>'));
  assert.ok(index.includes(
    '<div class="eyebrow">For e-commerce brands</div>'));
  assert.ok(index.includes('For e-commerce brands. Evidence, not proof.'));
  assert.ok(read('lib/chatbot.js').includes('for e-commerce brands'));
  assert.ok(read('lib/email.js').includes("'For e-commerce brands'"));
  for (const page of ['privacy', 'terms', 'refunds']) {
    assert.ok(read('public/' + page + '.html')
      .includes('For e-commerce brands.'), page);
  }
});

test('no forensics wording on customer surfaces', () => {
  const surfaces = [
    'public/index.html', 'public/dashboard.html', 'public/plans.html',
    'public/privacy.html', 'public/terms.html', 'public/refunds.html',
    'lib/chatbot.js', 'lib/email.js', 'lib/prompts.js',
    'lib/text-audit.js',
  ];
  for (const rel of surfaces) {
    // imageForensics is the internal API field name, kept for
    // compatibility; it is never shown as customer wording.
    const visible = read(rel).split('imageForensics').join('');
    assert.ok(!/forensic/i.test(visible), rel);
  }
  assert.ok(read('public/index.html').includes('Photo analysis'));
  assert.ok(read('public/dashboard.html').includes(
    '<p><strong>Photo analysis</strong></p>'));
});

test('no Try demo CTA; Start scan and demo section stay', () => {
  const index = read('public/index.html');
  assert.ok(!index.includes('Try the demo'));
  assert.ok(index.includes(
    '<a class="btn btn-dark" href="#demo">Start a free scan</a>'));
  assert.ok(index.includes('<section id="demo"'));
});

test('mobile hero photo keeps aspect, Risk pill never wraps', () => {
  const index = read('public/index.html');
  assert.ok(index.includes(
    '.console-risk{background:var(--black);color:#fff;' +
    'border-radius:999px;padding:5px 12px;font-weight:700;' +
    'white-space:nowrap;flex:0 0 auto}'));
  assert.ok(index.includes('.console-photo{position:relative;aspect-ratio:4/3;'));
  assert.ok(index.includes(
    'width:min(62%,240px);aspect-ratio:1;transform:translate(-50%,-50%)'));
  assert.ok(index.includes('.console-photo{aspect-ratio:4/3}'));
  assert.ok(!index.includes('.console-photo::before{content:"";' +
    'position:absolute;inset:18px'));
});

test('dashboard scans load independently of dashboard payload', () => {
  const dash = read('public/dashboard.html');
  const init = dash.indexOf('loadHistory(true);\n  load();');
  assert.ok(init > -1, 'history starts before dashboard payload');
  assert.ok(dash.includes('renderBreakdown(res.d.checks);'));
  assert.ok(dash.includes('if (!historyLoading && !historyLoaded)'));
  assert.ok(dash.includes(
    'if (!historyLoaded && !historyChecks.length)'));
});

test('dashboard endpoint fail-softs pricing and savings only', () => {
  const server = read('server.js');
  assert.ok(server.includes('Promise.allSettled(['));
  assert.ok(server.includes('stripe.getPricing(store)'));
  assert.ok(server.includes('savingsFor(user)'));
  assert.ok(server.includes('store.listChecks(user.id, 50)'));
});
