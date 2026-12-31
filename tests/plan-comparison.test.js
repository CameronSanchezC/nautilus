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
    'Same checker on every plan. Paid plans unlock your team, Gorgias, and API. No photos stored.',
    'Limits', 'Every plan', 'Paid plans', 'Reply draft',
    'Dashboard and check history', 'Billing, in plain words',
    'Everything in Free, plus:', 'Everything in Starter, plus:',
    'Everything in Growth, plus:',
    '>Free</div>',
    '>Starter</div>',
    '>Growth</div>',
    '>Scale</div>',
    'data-price="starter">$49</span>',
    'data-price="growth">$149</span>',
    'data-checks="starter">1,000</span>',
    'data-checks="growth">5,000</span>',
    'Checks / month',
    'Team seats',
    'AI photo check',
    'Gorgias',
    '>API</th>',
    'Support',
  ]) assert.ok(html.includes(line), line);

  // Grouped like a real comparison: header, four group rows, and
  // eight feature rows. No hero, notes cards, or final call to action.
  assert.strictEqual((html.match(/<tr[ >]/g) || []).length, 13);
  assert.strictEqual((html.match(/class="group-row"/g) || []).length, 4);
  assert.strictEqual((html.match(/class="mobile-group"/g) || []).length, 16);
  for (const gone of [
    'class="hero"', 'class="notes"', 'class="final"',
    'Compare every plan.', 'Why Growth?',
    'founding',
  ]) assert.ok(!html.toLowerCase().includes(gone.toLowerCase()), gone);

  // AI check is on all four plans.
  const ai = rowCells(html, 'AI photo check');
  assert.strictEqual((ai.match(/aria-label="Included"/g) || []).length, 4);
  assert.ok(!ai.includes('Not included'));
  const reply = rowCells(html, 'Reply draft');
  assert.strictEqual((reply.match(/aria-label="Included"/g) || []).length, 4,
    'reply draft is on every plan, not a Growth extra');
  const gorgias = rowCells(html, '>Gorgias<');
  assert.strictEqual((gorgias.match(/aria-label="Included"/g) || []).length, 3);
  assert.strictEqual((gorgias.match(/aria-label="Not included"/g) || []).length, 1);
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
    assert.match(html, /AI photo check/, route);
  }
});
