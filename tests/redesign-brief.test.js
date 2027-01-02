// Complete redesign brief: positioning, structure, trust, use cases,
// dashboard history load queue. Run: node --test tests/redesign-brief.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const html = read('public/index.html');
const estimator = read('public/estimator.html');
const dash = read('public/dashboard.html');

test('hero: category, plain subhead, free scan + demo, supporting line', () => {
  for (const text of [
    'For e-commerce brands',
    'signs of AI generation and manipulation',
    'evidence to review before making a claim decision',
    '>Start a free scan</a>',
    '>Book a demo</a>',
    'mailto:support@nautiluscx.com?subject=Book%20a%20Nautilus%20demo',
    'Built for better decisions.',
    'Keep the final decision in your team',
    'Illustrative scan report',
  ]) assert.ok(html.includes(text), text);
  // Headline hook preserved.
  assert.ok(html.includes('It might not exist.'));
});

test('structure order: problem, how, demo, integrations, use cases, pricing, trust, faq', () => {
  const order = ['id="problem"', 'id="how"', 'id="demo"', 'id="crm"',
    'id="use-cases"', 'id="economics"', 'id="pricing"', 'id="privacy"', 'id="faq"'];
  let last = -1;
  for (const id of order) {
    const at = html.indexOf(id);
    assert.ok(at > last, id);
    last = at;
  }
});

test('use cases cover the four brief categories', () => {
  for (const text of ['Apparel and footwear', 'Beauty and CPG',
    'Jewelry and accessories', 'Electronics and home goods',
    'href="#use-cases"']) assert.ok(html.includes(text), text);
});

test('how it works: submit, analyze, review', () => {
  for (const text of ['Customer submits a photo', 'Nautilus analyzes the image',
    'Agent reviews the report', 'Your team decides']) {
    assert.ok(html.includes(text), text);
  }
});

test('terminology: no accusatory or guaranteed claims', () => {
  for (const gone of ['AI fakes', 'confirmed fake', 'Confirmed fake',
    'refunds you could stop', 'Spot fake damage', 'fraud confirmed</',
    '100% accurate', 'Named processors']) {
    assert.ok(!html.includes(gone), gone);
  }
  assert.ok(estimator.includes('not guaranteed savings or confirmed fraud'));
  for (const kept of ['Flagged for review', 'Evidence, not proof',
    'Decision support',
    'never means fraud confirmed']) {
    assert.ok(html.includes(kept), kept);
  }
});

test('pricing clarity and unchanged tiers', () => {
  for (const text of ['One completed photo analysis counts as one scan',
    'Failed uploads do not count', 'No overage charges',
    '20 scans included', 'data-price="starter">$49',
    'data-price="growth">$149', 'Custom scans and seats',
    'What image types can I scan?']) {
    assert.ok(html.includes(text), text);
  }
});

test('integrations stay accurate: Gorgias live, no invented roadmap', () => {
  assert.ok(html.includes('Available today in Gorgias'));
  for (const gone of ['Zendesk', 'Salesforce', 'Kustomer']) {
    assert.ok(!html.includes(gone), gone);
  }
});

test('dashboard history: reload queued during load, retry on error', () => {
  assert.ok(dash.includes('historyReloadQueued'));
  assert.ok(dash.includes('if (reset) historyReloadQueued = true;'));
  assert.ok(dash.includes('id="history-retry"'));
  assert.ok(dash.includes('Could not load your scans.'));
});
