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

test('comparison page shows every plan and the Growth photo source line', () => {
  const html = read('public/plans.html');
  for (const line of [
    'Compare plans | Nautilus',
    'Same checker.',
    'Every plan uses the same checker model.',
    'Growth and Scale add photo source checks',
    '>Free</div>',
    '>Starter</div>',
    'Growth <span class="pop-badge">Most popular</span>',
    '>Scale</div>',
    'data-price="starter">$49</span>',
    'data-price="growth">$149</span>',
    'data-checks="starter">1,000</span>',
    'data-checks="growth">5,000</span>',
    'Photo source · Growth and Scale',
    'Reused photo detection',
    'Web photo match',
    'Screenshot signs',
    'Camera date and file data',
    'No match does not prove a photo is original.',
    'Founding prices',
  ]) assert.ok(html.includes(line), line);

  // Photo source is presented as Growth and Scale only: the first two
  // plan cells are dashes and the last two are included checks.
  for (const label of [
    'Reused photo detection',
    'Web photo match',
    'Screenshot signs',
    'Camera date and file data',
  ]) {
    const row = rowCells(html, label);
    assert.strictEqual((row.match(/aria-label="Not included"/g) || []).length, 2, label);
    assert.strictEqual((row.match(/aria-label="Included"/g) || []).length, 2, label);
    assert.ok(row.indexOf('Not included') < row.indexOf('Included'), label);
  }

  // The same model row is included on all four plans.
  const modelRow = rowCells(html, 'Same checker model');
  assert.strictEqual((modelRow.match(/aria-label="Included"/g) || []).length, 4);
  assert.ok(!modelRow.includes('Not included'));

  // Coming soon features stay labelled. The web-match row is built
  // copy, presented as Growth and Scale like the rest of photo source.
  assert.match(rowCells(html, 'Zendesk and Kustomer'), /Coming soon/);
  assert.match(rowCells(html, 'Custom rules for your team'), /Coming soon/);
  assert.match(html, /already appears on public web pages/);
  assert.ok(!html.includes('—'), 'comparison page has no em dash');
});

test('comparison page is linked and uses live pricing', () => {
  const plans = read('public/plans.html');
  assert.ok(plans.includes('fetch("/api/pricing")'));
  assert.ok(plans.includes('fetch("/api/billing/checkout"'));
  assert.ok(plans.includes('data-plan="starter"'));
  assert.ok(plans.includes('data-plan="growth"'));
  assert.ok(plans.includes('overflow-x:auto'),
    'table scrolls sideways instead of crushing on mobile');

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
    assert.match(html, /Compare every plan\./, route);
    assert.match(html, /Photo source · Growth and Scale/, route);
  }
});
