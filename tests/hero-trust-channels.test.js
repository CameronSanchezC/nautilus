// Hero trust card + channels icon cards + trimmed demo copy (Jan 1 2027).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('hero checks are replaced by the cream trust card', () => {
  const index = read('public/index.html');
  assert.ok(!index.includes('hero-checks'), 'checkmark row removed');
  assert.ok(!index.includes('hero-support'), 'old support line removed');
  assert.ok(index.includes('<div class="trust-card reveal">'));
  assert.ok(index.includes(
    '.trust-card{margin-top:36px;background:#F4EFE6;'));
  for (const line of [
    'Built for better decisions.',
    'Customer-submitted photos shouldn&rsquo;t be taken at face value.',
    '20 free scans',
    'Every month. No commitment.',
    '0 photos stored',
    'Your submitted photos aren&rsquo;t retained.',
    'Transparent findings',
    'See the indicators behind each analysis.',
    'Your team decides',
    'Nautilus informs. Your team makes the call.',
    'Evidence, not proof.',
    'Review the findings. Understand the signals.',
  ]) {
    assert.ok(index.includes(line), line);
  }
  const blocks = index.match(/class="trust-block"/g) || [];
  assert.strictEqual(blocks.length, 4, 'four trust blocks');
  const trust = index.slice(index.indexOf('class="trust-card'),
    index.indexOf('class="channels seam"'));
  assert.strictEqual((trust.match(/<svg /g) || []).length, 4,
    'one icon per trust block');
  assert.ok(index.includes('.trust-grid{grid-template-columns:repeat(4,minmax(0,1fr))}'));
  assert.ok(!index.includes('Same claim flow for customers'));
});

test('works where claims land is designed icon cards', () => {
  const index = read('public/index.html');
  assert.ok(!index.includes('channels-row'), 'plain text row removed');
  assert.ok(index.includes('Works where claims land'));
  assert.ok(index.includes('.channels-grid{display:grid;grid-template-columns:repeat(4,1fr);'));
  assert.ok(index.includes('.channel-card{background:#F4EFE6;'));
  const cards = index.match(/class="channel-card reveal"/g) || [];
  assert.strictEqual(cards.length, 4, 'four channel cards');
  const icons = index.match(/class="channel-icon"/g) || [];
  assert.strictEqual(icons.length, 4, 'one icon per channel card');
  for (const line of [
    '<h3>Help desk</h3>',
    'Review the evidence without leaving the ticket.',
    '<h3>API</h3>',
    'Send a photo and claim. Get the evidence back.',
    '<h3>Dashboard</h3>',
    'Run scans and review history in one place.',
    '<h3>No new portal for customers</h3>',
    'Customers keep using your normal claim flow.',
  ]) {
    assert.ok(index.includes(line), line);
  }
});

test('landing redundancy removed top to bottom', () => {
  const index = read('public/index.html');
  // Stats band repeated the console risk, trust free/photos, and pricing.
  assert.ok(!index.includes('stats-band'));
  assert.ok(!index.includes('stat-free'));
  // Privacy keeps only cards the trust card does not already cover.
  const privacy = index.slice(index.indexOf('id="privacy"'),
    index.indexOf('id="faq"'));
  assert.strictEqual((privacy.match(/privacy-card reveal/g) || []).length, 4);
  assert.ok(!privacy.includes('<h3>No photos stored</h3>'));
  assert.ok(!privacy.includes('<h3>Evidence, not proof</h3>'));
  // Integrations heading no longer repeats the channels heading.
  assert.ok(index.includes('In the ticket, not another tab.'));
  assert.ok(!index.includes('Works where your team already works.'));
  // Problem intro repeated the trust card; rows stay, intro goes.
  assert.ok(index.includes('Built for better decisions.'));
  assert.ok(!index.includes('Photos used to settle it'));
  assert.ok(!index.includes('Agents are left deciding which claims to trust'));
  const problem = index.slice(index.indexOf('id="problem"'),
    index.indexOf('id="how"'));
  assert.strictEqual((problem.match(/row-item reveal/g) || []).length, 3);
});

test('use-case card titles use the same bold as other cards', () => {
  const index = read('public/index.html');
  assert.ok(index.includes(
    '.row-item h3{font-size:clamp(26px,2.8vw,36px);font-weight:600;'));
  assert.ok(!index.includes('.row-item h3,.step h3{'));
  assert.ok(index.includes(
    '.row-item .kicker{justify-self:start;padding-top:8px;font-size:12px;' +
    'letter-spacing:.01em;text-transform:none;font-weight:600;color:#76563F}'));
});

test('demo copy is trimmed to one line', () => {
  const index = read('public/index.html');
  assert.ok(index.includes('<p>Upload a customer photo.</p>'));
  assert.ok(!index.includes(
    'Upload a customer photo. The live demo allows'));
  // Demo/Free limits still stated in FAQ.
  assert.ok(!index.includes('What does it cost?'));
  assert.ok(index.includes(
    'The live demo on this page allows 2 scans a day with a work email'));
});
