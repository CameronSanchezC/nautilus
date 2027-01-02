// January 2027 website review: visual claim intelligence positioning,
// terminology, ROI exposure, free/demo/reply consistency, risk-score
// explanation, report prominence, trust. Warm palette, pricing, and
// scan function preserved. Run: node --test tests/january-review.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const html = read('public/index.html');
const plans = read('public/plans.html');
const chatbot = read('lib/chatbot.js');
const stripe = read('lib/stripe.js');

test('positioning: visual claim intelligence, hook kept', () => {
  for (const text of [
    'Visual claim intelligence for e-commerce',
    'evidence to review before making a claim decision',
    'It might not exist.',
    'Evidence, not proof',
    'We show our work. Then you decide.',
    'Scanned. Not kept.',
    'Know what you&rsquo;re looking at <em>before</em> you refund.',
  ]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('Visual claim verification'));
  assert.ok(chatbot.includes('visual claim intelligence for e-commerce'));
});

test('terminology: generated/manipulated, no fakes or painted damage', () => {
  for (const text of [
    'The product image may be entirely synthetic',
    'The damage may have been digitally added',
    'AI-generated images', 'AI-edited images',
    'Three layers of analysis. One clear report.',
    'Likely AI-generated',
  ]) assert.ok(html.includes(text), text);
  for (const gone of ['The item never existed', 'painted in',
    'AI-made', 'fake damage', 'AI fakes']) {
    assert.ok(!html.includes(gone), gone);
    assert.ok(!chatbot.includes(gone), 'chatbot: ' + gone);
  }
});

test('report is the centerpiece: workflow, categories, history', () => {
  for (const text of [
    'Illustrative scan report',
    'Customer submits a photo',
    'Nautilus analyzes the image',
    'Agent reviews the report',
    'Image forensics', 'Product intelligence', 'Claim verification',
    'Image authenticity', 'Manipulation indicators',
    'Report saved to scan history',
    'Your scan report will appear here.',
  ]) assert.ok(html.includes(text), text);
});

test('risk score explained wherever 85 or a score appears', () => {
  for (const text of [
    'higher means stronger manipulation indicators',
    'It is not a probability, and it does not prove fraud',
    'What does the risk score mean?',
    'Read it with the evidence indicators in the report.',
  ]) assert.ok(html.includes(text), text);
  assert.ok(chatbot.includes('not a probability and not'));
  assert.ok(chatbot.includes('proof of fraud'));
});

test('ROI calculator speaks exposure, not stopped refunds', () => {
  for (const text of [
    'Understand your potential claim exposure.',
    'Estimate how much refund activity could benefit from additional photo review.',
    'Monthly photo-based refund claims',
    'Average refund value',
    'Flagged for additional review',
    'independently confirmed as invalid',
    'Potential refund exposure identified, per month',
    'Exposure net of plan cost',
    'Flagged for review does not mean invalid.',
    'not guaranteed savings or confirmed fraud',
    // Defaults unchanged: 200 x 5% x 50% x $60 = $300, Starter $49.
    '<div class="big" id="at-risk">$300</div>',
    'Starter, $49 a month', '$251 a month',
  ]) assert.ok(html.includes(text), text);
  for (const gone of ['Estimated refunds avoided', 'Run your own numbers',
    'refunds you could stop']) assert.ok(!html.includes(gone), gone);
});

test('free vs demo and replies consistent across surfaces', () => {
  for (const page of [html, plans, chatbot]) {
    assert.ok(/2 (demo )?scans a day/.test(page), 'demo limit');
    assert.ok(page.includes('20 dashboard scans a month') ||
      page.includes('20 scans a month'), 'free limit');
    assert.ok(/standard reply draft/i.test(page), 'standard reply');
    assert.ok(/custom reply drafts are on paid plans/i.test(page) ||
      /Custom reply drafts<small>Paid plans/.test(page) ||
      /Paid plans can customize/.test(page), 'custom reply');
  }
  assert.ok(html.includes('How do demo scans and Free scans differ?'));
  assert.ok(html.includes('Are reply drafts included?'));
  assert.ok(html.includes('Standard reply draft on every scan'));
  assert.ok(plans.includes('Scan report, standard reply draft, and history'));
});

test('scan is the customer term, including checkout copy', () => {
  assert.ok(stripe.includes("' claim-photo scans per month'"));
  assert.ok(!stripe.includes('claim-photo checks'));
  assert.ok(html.includes('What counts as a scan?'));
});

test('trust: privacy, security, limits, no invented certification', () => {
  for (const text of [
    'No photos stored', 'Account security',
    'Two-factor authentication, hashed passwords and API keys',
    'Decision support', 'Flagged for review never means fraud confirmed',
    'href="/privacy"', 'href="/terms"',
  ]) assert.ok(html.includes(text), text);
  for (const gone of ['SOC 2', 'ISO 27001', 'HIPAA']) {
    assert.ok(!html.includes(gone), gone);
  }
});

test('warm palette and pricing preserved, no em dashes', () => {
  for (const tone of ['--cream:#F4EFE6', '--sand:#E5D8C5',
    '--brown:#76563F', '--espresso:#35291F', '--taupe:#A58A70']) {
    assert.ok(html.includes(tone), tone);
  }
  for (const fact of ['20 scans included', 'data-price="starter">$49',
    'data-price="growth">$149', 'Custom scans and seats']) {
    assert.ok(html.includes(fact), fact);
  }
  assert.ok(!html.includes('\u2014'));
  assert.ok(!plans.includes('\u2014'));
});
