// Plan comparison page tests.
// Run: node --test tests/plan-comparison.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function rowCells(html, label) {
  const at = html.indexOf(label);
  assert.ok(at > -1, label);
  const end = html.indexOf('</tr>', at);
  assert.ok(end > at, label + ' row ends');
  return html.slice(at, end);
}

test('comparison page is short and shows every plan', () => {
  const html = read('public/plans.html');
  for (const line of [
    'Compare plans | Nautilus',
    '<h1>Compare plans</h1>',
    'Same scanner on every plan. Free is dashboard only, with 20 scans a month.',
    'Limits', 'Every plan', 'Paid plans',
    'Scan report, standard reply draft, and history', '>Scans and billing</h2>',
    'Everything in Free, plus:', 'Everything in Starter:',
    'Everything in Growth, plus:',
    '>Free</div>',
    '>Starter</div>',
    '>Growth</div>',
    '>Scale</div>',
    'data-price="starter">$49</span>',
    'data-price="growth">$149</span>',
    'data-checks="starter">1,000</span>',
    'data-checks="growth">5,000</span>',
    'Scans / month',
    'Team seats',
    'Scan report',
    'Helpdesk integration',
    'Gorgias private note and tag on damage claims',
    '>API</th>',
    'Support', 'Custom reply drafts',
    'Your voice, policy, and sign-off',
  ]) assert.ok(html.includes(line), line);

  // Grouped like a real comparison: header, three group rows, and
  // seven feature rows. The three all-plan features share one row, and
  // Support has no group label repeating its own row.
  assert.strictEqual((html.match(/<tr[ >]/g) || []).length, 11);
  assert.strictEqual((html.match(/class="group-row"/g) || []).length, 3);
  assert.strictEqual((html.match(/class="mobile-group"/g) || []).length, 12);
  for (const gone of [
    'class="hero"', 'class="notes"', 'class="final"',
    'Compare every plan.', 'Why Growth?',
    'plan-note', 'mobile-plan-note', 'Billing, in plain words',
    'Paid plans unlock your team', 'Try real claim photos',
    'For small support teams.', 'For growing support teams.',
    'For high claim volume.', 'For e-commerce brands.',
    'founding',
  ]) assert.ok(!html.toLowerCase().includes(gone.toLowerCase()), gone);

  // Scan report is on all four plans.
  const ai = rowCells(html, 'Scan report');
  assert.strictEqual((ai.match(/aria-label="Included"/g) || []).length, 4);
  assert.ok(!ai.includes('Not included'));
  assert.ok(ai.includes('reply draft'),
    'reply draft is on every plan, not a Growth extra');
  // Email support is on Free too, not a paid extra.
  const support = rowCells(html, '>Support</th>');
  assert.ok(support.includes('<td>Email</td><td>Email</td>'),
    'Free and Starter both show Email support');
  assert.ok(!support.includes('Not included'));
  assert.ok(html.indexOf('>Support</th>') < html.indexOf('>Paid plans</th>'),
    'support sits in the Every plan group');
  // Custom reply drafts are paid only: Free excluded, paid included.
  const custom = rowCells(html, 'Custom reply drafts');
  assert.strictEqual((custom.match(/aria-label="Included"/g) || []).length, 3);
  assert.strictEqual((custom.match(/aria-label="Not included"/g) || []).length, 1);
  assert.ok(html.indexOf('Custom reply drafts') > html.indexOf('>Paid plans</th>'),
    'custom replies sit in the Paid plans group');
  const freeCard = html.slice(html.indexOf('data-plan-card="free"'),
    html.indexOf('data-plan-card="starter"'));
  assert.ok(freeCard.includes('<li><span>Support</span><strong>Email</strong></li>'),
    'mobile Free card shows Email support');
  assert.ok(!html.includes('Gorgias, API, and email support'),
    'Starter does not sell email support as an upgrade');
  const gorgias = rowCells(html, '>Helpdesk integration<');
  assert.strictEqual((gorgias.match(/aria-label="Included"/g) || []).length, 3);
  assert.strictEqual((gorgias.match(/aria-label="Not included"/g) || []).length, 1);
  // Valid review points: what counts as a check, failed checks,
  // the limit, the shared pool, and how Scale is priced. No
  // popularity or recommendation badge without customer data.
  for (const line of [
    'Each completed photo scan uses one monthly scan. Failed scans do not count.',
    'In Gorgias, only damage claims with a photo use a scan.',
    'Team seats share one monthly scan pool.',
    'At your limit, scans pause until the 1st unless you move to a bigger plan.',
    'Scale price is based on monthly scan volume, agreed before you start.',
    'Helpdesk integration',
  ]) assert.ok(html.includes(line), line);
  assert.strictEqual((html.match(/<span>Helpdesk integration<\/span>/g) || []).length, 3,
    'mobile cards use the Helpdesk integration label, Growth spells out verdict notes');
  assert.ok(html.includes('<span>Help desk verdict notes</span>'));
  for (const gone of ['Most popular', 'Recommended', 'Enterprise']) {
    assert.ok(!html.includes(gone), gone);
  }
  assert.ok(!html.includes('—'), 'comparison page has no em dash');
});

test('comparison page is linked and uses live pricing', () => {
  const plans = read('public/plans.html');
  assert.ok(plans.includes('fetch("/api/pricing")'));
  assert.ok(plans.includes('fetch("/api/billing/checkout"'));
  assert.ok(plans.includes('data-plan="starter"'));
  assert.ok(plans.includes('data-plan="growth"'));
  assert.ok(plans.includes('class="mobile-plans"'),
    'mobile gets stacked plan cards');
  assert.ok(plans.includes('.table-shell{display:none}'),
    'wide table is hidden on mobile');
  assert.strictEqual((plans.match(/<article class="mobile-plan/g) || []).length, 4,
    'one mobile card per plan');
  assert.strictEqual((plans.match(/data-plan-tab=/g) || []).length, 4,
    'mobile plan picker has one tab per plan');
  assert.ok(plans.includes('data-plan-card="growth"'),
    'mobile picker defaults to the Growth card');
  assert.strictEqual((plans.match(/data-free-plan-btn/g) || []).length, 3,
    'desktop and mobile free buttons both update when signed in');

  const index = read('public/index.html');
  assert.ok((index.match(/href="\/plans"/g) || []).length >= 3,
    'landing nav, pricing, and footer link to the comparison page');
  assert.ok(index.includes('Compare all plans'));
  assert.ok(read('public/dashboard.html').includes('href="/plans">Compare plans</a>'));

  // Scale is custom, so its call to action is Contact us by email,
  // not the waitlist, on both the landing card and comparison page.
  const contact = 'href="mailto:support@nautiluscx.com?subject=Nautilus%20Scale%20plan">Contact us</a>';
  assert.ok(index.includes(contact), 'landing Scale card says Contact us');
  assert.ok(plans.includes(contact), 'comparison Scale column says Contact us');
  // Price text size is consistent across plans: the small "/ month"
  // suffix style must not shrink the live price span itself, or Starter
  // and Growth render tiny next to Free $0 and Scale Custom.
  assert.ok(plans.includes('.plan-price span:not([data-price]){font-size:13px'),
    'plans suffix style excludes the price span');
  assert.ok(!plans.includes('.plan-price span{'),
    'no bare plan-price span rule shrinks the price');
  assert.ok(index.includes('.price .amt span:not([data-price]){font-size:16px'),
    'landing suffix style excludes the price span');
  assert.ok(!index.includes('.price .amt span{'),
    'no bare amt span rule shrinks the landing price');
  // Common ground: a numeric price and Scale "Custom" share one size
  // and weight (38px/350 on mobile cards, 36px/350 in the desktop
  // table), with the live price span inheriting both exactly.
  assert.ok(plans.includes('.mobile-plan .plan-price{font-size:38px;font-weight:350'),
    'mobile price and Custom share size and weight');
  assert.ok(plans.includes('.plan-price{font-size:36px;font-weight:350'),
    'desktop price and Custom share size and weight');
  assert.ok(plans.includes('.plan-price [data-price]{font:inherit;letter-spacing:inherit}'),
    'live price inherits the shared size and weight');
  assert.ok(index.includes('.price .amt [data-price]{font:inherit;letter-spacing:inherit}'),
    'landing live price inherits the shared size and weight');
  assert.ok(!plans.includes('/#waitlist'), 'comparison page does not send Scale to the waitlist');
  assert.ok(!/founding prices/i.test(plans), 'no founding prices copy');
  assert.ok(!/founding prices/i.test(index), 'no founding prices copy on landing');

  const server = read('server.js');
  assert.ok(server.includes("'/plans': 'plans.html'"));
  assert.ok(server.includes("'/compare': 'plans.html'"));
});

test('comparison routes serve the page', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-plans-'));
  const port = 33000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    app.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  for (const route of ['/plans', '/compare']) {
    const res = await fetch(base + route);
    assert.strictEqual(res.status, 200, route);
    const html = await res.text();
    assert.match(html, /<h1>Compare plans<\/h1>/, route);
    assert.match(html, /Scan report/, route);
  }
});
