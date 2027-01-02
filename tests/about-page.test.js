// About page: white ground, cream cards, founder copy, nav/footer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('about route is served', () => {
  assert.ok(read('server.js').includes("'/about': 'about.html',"));
});

test('about page is white ground with cream cards', () => {
  const about = read('public/about.html');
  assert.ok(about.includes('<title>About | Nautilus</title>'));
  assert.ok(about.includes('<meta name="theme-color" content="#FFFFFF">'));
  assert.ok(about.includes('body{min-height:100dvh;background:#FFFFFF;'));
  assert.ok(!about.includes('How we work'));
  assert.ok(about.includes('.belief{background:#F4EFE6;'));
  assert.strictEqual((about.match(/class="belief"/g) || []).length, 4);
  // No CTA section on About; header nav only.
  assert.ok(!about.includes('class="cta"'));
  assert.ok(!about.includes('Book a demo'));
  assert.ok(about.includes('.founder{margin-top:56px;background:#F4EFE6;'));
  assert.ok(about.includes(
    '.btn-primary{background:#161616;color:#F4EFE6;'));
  assert.ok(about.includes('border-radius:9px'));
  assert.ok(!/forensic/i.test(about));
  assert.ok(!about.includes('—'), 'no em dashes in product copy');
});

test('about page carries the founder copy', () => {
  const about = read('public/about.html');
  for (const line of [
    'Built from firsthand experience.',
    'Our story', 'Our perspective', 'Our vision',
    'Build around real problems.',
    'Keep people in control of decisions.',
    'helps e-commerce brands operate smarter.',
    'Nautilus. For e-commerce brands.',
    'Cameron Sanchez',
    'Founder, Nautilus',
    'With six years of experience in e-commerce customer experience, ' +
      'I saw firsthand how brands were being taken advantage of by ' +
      'bad actors, especially as AI-generated images became more common.',
    'I started Nautilus because I wanted customer experience teams ' +
      'to feel more confident in their decisions.',
    'Does this look real?',
    'That was the problem I wanted to solve. I knew there had to be ' +
      'a better way for teams to verify what they were seeing and ' +
      'make decisions with confidence.',
  ]) assert.ok(about.includes(line), line);
});

test('about is linked from landing and plans nav and footer', () => {
  const index = read('public/index.html');
  // Desktop nav, mobile menu, footer Company column.
  assert.strictEqual(index.split('href="/about"').length - 1, 3);
  assert.ok(index.includes(
    '<div><h4>Company</h4><ul>\n' +
    '        <li><a href="/about">About</a></li>'));
  const plans = read('public/plans.html');
  assert.strictEqual(plans.split('href="/about"').length - 1, 2);
  const about = read('public/about.html');
  assert.ok(about.includes(
    '<a href="/about" aria-current="page">About</a>'));
});
