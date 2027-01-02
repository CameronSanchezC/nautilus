// Landing capitalization: sentence case for headings, buttons, and labels.
// The hero eyebrow is the only all-caps treatment.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public/index.html'), 'utf8');
const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

test('only the eyebrow is forced uppercase; nothing is title-cased by CSS', () => {
  const uppercaseRules = css.split('\n').filter((line) => line.includes('text-transform:uppercase'));
  assert.strictEqual(uppercaseRules.length, 1, uppercaseRules.join('\n'));
  assert.ok(uppercaseRules[0].startsWith('.eyebrow{'), uppercaseRules[0]);
  assert.ok(!css.includes('text-transform:capitalize'));
});

test('formerly all-caps labels render in sentence case without caps tracking', () => {
  for (const selector of ['.stamp{', '.stat .tag{', '.risk-scale{', '.row-item .kicker{',
    'label{', '.walk-label{', '.price .tier{', 'footer h4{', '.checker-step{',
    '.verdict-stamp{', '.evidence-title{', '.console-top{', '.channels-label{']) {
    const rule = css.split('\n').find((line) => line.startsWith(selector));
    assert.ok(rule, selector);
    assert.ok(rule.includes('text-transform:none'), rule);
    assert.ok(!/letter-spacing:\.(?:1[0-9]|2[0-9])em/.test(rule), rule);
  }
});

test('headings, buttons, and labels avoid title case', () => {
  for (const gone of ['Terms of Service', 'Privacy Policy', 'Refund Policy',
    '>Optional</span>']) {
    assert.ok(!html.includes(gone), gone);
  }
  for (const kept of ['Terms of service', 'Privacy policy', 'Refund policy',
    '<span class="optional">optional</span>', '>Start a free scan</a>',
    '>Book a demo</a>', 'Customer claim', 'Works where claims land']) {
    assert.ok(html.includes(kept), kept);
  }
});
