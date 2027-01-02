// Wording tests. Run: node --test tests/wording.test.js
// Visual claim intelligence wording in hero, a section, and footer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('hero eyebrow says visual claim intelligence', () => {
  assert.ok(html.includes(
    '<div class="eyebrow">Visual claim intelligence for e-commerce</div>'));
});

test('marketing says verify, product wording stays scan', () => {
  for (const text of [
    'content="Visual claim intelligence for e-commerce. ' +
      'Nautilus analyzes customer-submitted product photos',
    '<p class="sub">Nautilus analyzes customer-submitted product photos ' +
      'for signs of AI generation and manipulation',
    '<h2>Know what you&rsquo;re looking at <em>before</em> you refund.</h2>',
    'Start a free scan', 'Scan this photo', '20 scans included',
  ]) assert.ok(html.includes(text), text);
  for (const gone of [
    'Checking\\u2026', 'Customer photo to check', 'Ready to check',
    'Checking the words', 'Checking progress',
  ]) assert.ok(!html.includes(gone), gone);
});

test('how it works intro is short, no repeated show-work line', () => {
  assert.ok(html.includes('Three layers of analysis. One clear report.'));
  assert.ok(!html.includes('shows its work'));
  assert.ok(!html.includes('We show our work, then you decide'));
});

test('footer tagline is short, copyright keeps category', () => {
  assert.ok(html.includes(
    '<p>Visual claim intelligence for e-commerce. Evidence, not proof.</p>'));
  assert.ok(html.includes(
    '&copy; 2026 Nautilus. Nautilus™ is our trademark. Visual claim intelligence for e-commerce.'));
});

test('damage-only line in Gorgias section and FAQ', () => {
  const line = 'Only damage claims scanned. No wasted scans, ' +
    'no customer photos touched otherwise.';
  const crm = html.slice(html.indexOf('id="crm"'), html.indexOf('id="economics"'));
  const faq = html.slice(html.indexOf('id="faq"'));
  assert.ok(crm.includes(line));
  assert.ok(faq.includes('Do you scan every customer photo?'));
  assert.ok(faq.includes(line));
});

test('title, pricing, and wordmark preserved, no em dashes', () => {
  assert.ok(html.includes('<title>Nautilus | Fraud Prevention</title>'));
  assert.ok(html.includes('>1,000</span> scans'));
  assert.ok(html.includes('>5,000</span> scans'));
  assert.ok(html.includes('<span class="brand-name">Nautilus</span>'));
  assert.ok(!html.includes('\u2014'));
});

test('no filler or repeated sales lines', () => {
  for (const phrase of [
    'walking out', 'many times over', 'from at $49',
    'no sales call', 'Photos stored. Ever.',
    'help decide what we build next',
    'join the founding teams',
    'Simple pricing. Start free.',
    'Paid plans are founding prices',
    'early teams lock them in',
  ]) assert.ok(!html.includes(phrase), phrase);
  const count = (phrase) => html.split(phrase).length - 1;
  assert.ok(count('never stored') <= 1, 'never stored repeats');
  assert.ok(count('E-commerce fraud protection') <= 2,
    'e-commerce line repeats');
  assert.ok(count('no card') <= 2, 'no card repeats');
});

test('claim examples span apparel, CPG, toys, and pet', () => {
  const read = (name) => fs.readFileSync(
    path.join(__dirname, '..', 'public', name), 'utf8');
  const dashboard = read('dashboard.html');
  const admin = read('admin.html');
  // Landing: apparel walkthrough, CPG hero, toy demo placeholder,
  // and all four categories named in the problem row.
  for (const text of [
    'Hoodie arrived with a torn seam',
    'Label text is backwards.',
    'The leak may have been digitally added.',
    'torn hoodie, leaking shampoo bottle, broken toy, ' +
      'or ripped dog food bag',
    'placeholder="e.g. Toy arrived with a cracked wheel, ' +
      'wants a refund"',
  ]) assert.ok(html.includes(text), text);
  // Dashboard: pet placeholder, CPG API example.
  assert.ok(dashboard.includes(
    'placeholder="e.g. Dog food bag arrived ripped, ' +
    'wants a refund"'));
  assert.ok(dashboard.includes('Shampoo bottle arrived leaking'));
  // Admin training: pet toy example.
  assert.ok(admin.includes(
    'placeholder="Example: customer says the dog toy arrived ' +
    'split at the seam"'));
  for (const page of [html, dashboard, admin]) {
    assert.ok(!/protein/i.test(page), 'protein example remains');
    assert.ok(!page.includes('powder everywhere'));
    assert.ok(!page.includes('tub arrived'));
    assert.ok(!page.includes('Seal text is backwards'));
  }
  // Checker prompts cover more than packaged powder.
  const server = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'prompts.js'), 'utf8');
  const audit = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'text-audit.js'), 'utf8');
  for (const text of [
    'fabric tears fray', 'plastic and glass crack',
    'powder piles and clumps unevenly', 'tags',
    'pet food bags',
  ]) assert.ok(server.includes(text), text);
  assert.ok(audit.includes('clothing tags'));
  assert.ok(audit.includes('pet food bags'));
});

test('pricing facts preserved', () => {
  for (const fact of [
    '$0', '$49', '$149', '20 scans included',
    '>1,000</span> scans included', '>5,000</span> scans included',
    '<h2>Pricing</h2>',
    '25 team seats', 'API access',
  ]) assert.ok(html.includes(fact), fact);
});

test('admin copy is trimmed, key facts kept', () => {
  const admin = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
  for (const gone of [
    'plus helping customers when someone needs a hand',
    'The latest signups, demo emails, and scans.',
    'Thirty days of activity, demo to paid',
    'All scans, by result.', 'Every step, all time.',
    'Where accounts sit today.',
    'Search, click a name to see the detail',
    'Teams who asked for access',
    'Work emails people gave to try the live demo.',
    'The latest scans across the demo',
    'cannot skew this benchmark',
    'with no email sent',
    'Sent through Gmail or Resend, managed here.',
    'separate from your own customer alerts',
    'Customers control their own alerts',
    'Highest tier. Custom price and scans for this customer only.',
    'Secrets stay in the server environment.',
    'the donut fills in with the first verdict',
  ]) assert.ok(!admin.includes(gone), gone);
  for (const kept of [
    'Existing subscribers never get a worse deal.',
    'Free stays 20 scans a month.',
    'Daily scans (bars) and signups (line).',
    'Most scans this month, closest to their limit first.',
    'Your uploads only, scored on their own. Photos are not stored.',
    'For Gorgias, open the ticket to see the photo.',
    'Email when a customer hits 80% and 100%',
    'At most once an hour per source.',
  ]) assert.ok(admin.includes(kept), kept);
  assert.ok(!admin.includes('\u2014'));
});

test('customer dashboard copy is trimmed, key facts kept', () => {
  const dashboard = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  for (const gone of [
    'hero-sub', 'keep an eye on this month',
    'evidence behind the call',
    'Your plan, how many scans you get',
    'Pick a platform to see how to connect it',
    'Connect Gorgias once below',
    'skipped quietly', 'Tell us you need Zendesk',
    'Tell us you need Kustomer',
    'Who this account belongs to',
    'Each person signs in with their own email',
    'Run your first one and the split lands here',
    'Your first verdict will land here',
  ]) assert.ok(!dashboard.includes(gone), gone);
  for (const kept of [
    'Damage claims only.',
    'do not count toward your limit',
    'The customer never sees it.',
    'stored encrypted and never shown again',
    'Each damage-claim photo is scanned once',
    'Scans from a connection count toward your monthly limit.',
    'Account and billing emails always send.',
    'Usage resets on the 1st',
    'Only the owner can change billing or roles.',
    'Your result will appear here.',
  ]) assert.ok(dashboard.includes(kept), kept);
  assert.ok(!dashboard.includes('\u2014'));
});


test('customer pages carry no founder or internal copy', () => {
  const read = (name) => fs.readFileSync(
    path.join(__dirname, '..', 'public', name), 'utf8');
  const pages = [
    'index.html', 'plans.html', 'dashboard.html', 'login.html',
    'signup.html', 'accept-invite.html', 'forgot-password.html',
    'reset-password.html', 'verify-email.html', 'two-factor-setup.html',
    'terms.html',
    'privacy.html', 'refunds.html',
  ];
  const banned = [
    'founding', 'early access', 'build next', 'Most popular',
    'Customer login', 'Recommended for admin accounts',
    'not switched on yet', 'not open yet', 'Tell us what',
    'No weaker model', 'CX teams', 'API on Scale',
    'Custom rules for your team', '1 caught fake = covered',
  ];
  for (const page of pages) {
    const text = read(page);
    for (const phrase of banned) {
      assert.ok(!text.toLowerCase().includes(phrase.toLowerCase()),
        page + ': ' + phrase);
    }
    assert.ok(!text.includes('\u2014'), page + ' has no em dash');
  }
  // The waitlist form is gone from the customer site. Privacy still
  // discloses retention of existing waitlist records.
  for (const page of ['index.html', 'plans.html', 'dashboard.html']) {
    assert.ok(!/waitlist/i.test(read(page)), page + ' has no waitlist');
  }
  assert.ok(html.includes('Help desk integration and API are available on paid plans.'));
  assert.ok(html.includes('<a class="btn btn-white" href="/signup">Start free</a>'));
  assert.ok(html.includes('<a class="btn btn-outline" href="#how">See how it works</a>'));
  assert.ok(read('login.html').includes('<h1>Log in</h1>'));
  for (const page of ['terms.html', 'privacy.html', 'refunds.html']) {
    assert.ok(read(page).includes('support@nautiluscx.com'), page);
    assert.ok(!read(page).includes('[contact email]'), page);
  }
});

test('no small business personal email exception copy', () => {
  const read = (rel) => fs.readFileSync(
    path.join(__dirname, '..', rel), 'utf8');
  for (const rel of [
    'public/index.html', 'public/signup.html',
    'public/dashboard.html', 'server.js',
  ]) {
    const text = read(rel);
    assert.ok(!text.includes('Small business on a personal email'), rel);
    assert.ok(!text.includes('we will set you up'), rel);
    assert.ok(!text.includes('we will set them up'), rel);
  }
});

test('landing has no numbered section eyebrow pills', () => {
  const plans = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'plans.html'), 'utf8');
  for (const page of [html, plans]) {
    assert.ok(!page.includes('sec-num'));
    assert.ok(!/0[1-8] - (THE PROBLEM|HOW IT WORKS|LIVE DEMO|INTEGRATIONS|THE MATH|PRICING|PRIVACY|FAQ)/.test(page));
  }
  // Headings and functional pills stay.
  for (const kept of [
    '<h2>Photos used to settle it. Now they need a second look.</h2>',
    '<h2>We show our work. Then you decide.</h2>',
    '<h2>Pricing</h2>',
    '<h2>Scanned. Not kept.</h2>',
    '<h2>Straight answers.</h2>',
    '<span class="stamp">Likely AI-edited</span>',
    '<span class="soon live">Available</span>',
  ]) assert.ok(html.includes(kept), kept);
});
