// Wording tests. Run: node --test tests/wording.test.js
// E-commerce fraud protection wording in hero, a section, and footer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('hero eyebrow says e-commerce fraud protection', () => {
  assert.ok(html.includes(
    '<div class="eyebrow">E-commerce fraud protection</div>'));
});

test('how it works section mentions e-commerce fraud protection', () => {
  assert.ok(html.includes(
    'E-commerce fraud protection that shows its work.'));
});

test('footer tagline says e-commerce fraud protection', () => {
  assert.ok(html.includes(
    '<p>E-commerce fraud protection. Spot fake customer photos'));
  assert.ok(html.includes(
    '&copy; 2026 Nautilus. E-commerce fraud protection.'));
});

test('damage-only line in Gorgias section and FAQ', () => {
  const line = 'Only damage claims checked. No wasted checks, ' +
    'no customer photos touched otherwise.';
  const crm = html.slice(html.indexOf('id="crm"'), html.indexOf('id="economics"'));
  const faq = html.slice(html.indexOf('id="faq"'));
  assert.ok(crm.includes(line));
  assert.ok(faq.includes('Do you check every customer photo?'));
  assert.ok(faq.includes(line));
});

test('title, pricing, and wordmark preserved, no em dashes', () => {
  assert.ok(html.includes('<title>Nautilus | Fraud Prevention</title>'));
  assert.ok(html.includes('1,000 checks'));
  assert.ok(html.includes('5,000 checks'));
  assert.ok(html.includes('<span class="brand-name">Nautilus</span>'));
  assert.ok(!html.includes('\u2014'));
});
