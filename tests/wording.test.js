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

test('how it works intro is short, no repeated show-work line', () => {
  assert.ok(html.includes('Three checks. One clear verdict.'));
  assert.ok(!html.includes('shows its work'));
  assert.ok(!html.includes('We show our work, then you decide'));
});

test('footer tagline is short, copyright keeps category', () => {
  assert.ok(html.includes(
    '<p>Spot fake damage photos before refunding. Evidence, not proof.</p>'));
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
  assert.ok(html.includes('>1,000</span> checks'));
  assert.ok(html.includes('>5,000</span> checks'));
  assert.ok(html.includes('<span class="brand-name">Nautilus</span>'));
  assert.ok(!html.includes('\u2014'));
});

test('no filler or repeated sales lines', () => {
  for (const phrase of [
    'walking out', 'many times over', 'from at $49',
    'no sales call', 'Photos stored. Ever.',
    'help decide what we build next</p>',
    'join the founding teams',
  ]) assert.ok(!html.includes(phrase), phrase);
  const count = (phrase) => html.split(phrase).length - 1;
  assert.ok(count('never stored') <= 1, 'never stored repeats');
  assert.ok(count('E-commerce fraud protection') <= 2,
    'e-commerce line repeats');
  assert.ok(count('no card') <= 2, 'no card repeats');
});

test('claim examples use apparel, not protein powder', () => {
  const read = (name) => fs.readFileSync(
    path.join(__dirname, '..', 'public', name), 'utf8');
  const dashboard = read('dashboard.html');
  const admin = read('admin.html');
  assert.ok(html.includes(
    'placeholder="e.g. Hoodie arrived with a torn seam, ' +
    'wants a refund"'));
  assert.ok(dashboard.includes(
    'placeholder="e.g. Hoodie arrived with a torn seam, ' +
    'wants a refund"'));
  assert.ok(dashboard.includes(
    'Hoodie arrived with a torn seam'));
  assert.ok(admin.includes(
    'placeholder="Example: customer says the hoodie arrived ' +
    'with a torn seam"'));
  for (const page of [html, dashboard, admin]) {
    assert.ok(!/protein/i.test(page), 'protein example remains');
    assert.ok(!page.includes('powder everywhere'));
    assert.ok(!page.includes('tub arrived'));
  }
});

test('pricing facts preserved', () => {
  for (const fact of [
    '$0', '$49', '$149', '20 checks included',
    '>1,000</span> checks included', '>5,000</span> checks included',
    'Every account gets 20 free checks a month, no card. ' +
      'Paid plans are founding prices: early teams lock them in ' +
      'and help decide what we build next.',
    'Duplicate photo detection', '25 team seats',
    'Custom rules for your team', 'API on Scale',
  ]) assert.ok(html.includes(fact), fact);
});
