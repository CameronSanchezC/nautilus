// Professional hardening (Dec 31, 2026): deploy smoke local
// page audit, frontend error boundary instead of a blank page,
// health/version identity, security headers, and a duplicate
// function audit (a duplicated csvCell was dead code: hoisting
// made the later definition silently win for every caller).
// Run: node --test tests/hardening.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const smoke = require('../scripts/deploy-smoke.js');
const boundary = require('../public/assets/error-boundary.js');

test('local smoke: every public page parses, ids resolve, boundary in', () => {
  const { files, problems } = smoke.checkLocalPages();
  assert.ok(files.length >= 16, files.join(','));
  assert.deepStrictEqual(problems, []);
});

test('smoke audit catches the blank-page regressions', () => {
  // Eaten quote (admin growth chart, Dec 31 2026).
  const eaten = '<script src="/assets/error-boundary.js"></script>' +
    '<script>var t = (d.checks || 0) +  scans, " + x;</script>';
  assert.ok(smoke.checkPageHtml('x.html', eaten)
    .some((p) => p.includes('does not parse')));
  // Renamed id reference with no matching element (dashboard).
  const renamed = '<script src="/assets/error-boundary.js"></script>' +
    '<input id="history-checked-by">' +
    '<script>["history-scanned-by"].forEach(function(id){ $(id); });</script>';
  assert.ok(smoke.checkPageHtml('x.html', renamed)
    .some((p) => p.includes('history-scanned-by')));
  // Missing boundary include is a failure, not a shrug.
  assert.ok(smoke.checkPageHtml('x.html', '<p>hi</p>')
    .some((p) => p.includes('error-boundary')));
});

test('every public page loads the error boundary first', () => {
  const pub = path.join(root, 'public');
  for (const file of fs.readdirSync(pub).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(pub, file), 'utf8');
    const boundaryAt = html.indexOf('/assets/error-boundary.js');
    assert.ok(boundaryAt !== -1, file + ' includes error boundary');
    const firstInline = html.indexOf('<script>');
    if (firstInline !== -1) {
      assert.ok(boundaryAt < firstInline,
        file + ': boundary loads before page scripts');
    }
  }
});

function fakeElement(tag) {
  return {
    tag, children: [], style: {}, textContent: '', parentNode: null,
    setAttribute() {},
    addEventListener() {},
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((c) => c !== child);
    },
  };
}

test('error boundary shows a reload fallback on a blank page', () => {
  boundary._reset();
  const body = fakeElement('body');
  body.textContent = 'Home Run a scan History';
  const doc = {
    body,
    createElement: fakeElement,
    querySelectorAll: () => [fakeElement('section')],
    querySelector: () => null, // no .section.active: init died
  };
  assert.strictEqual(boundary.pageLooksBlank(doc), true);
  let reloaded = false;
  assert.strictEqual(
    boundary.showFallback(doc, () => { reloaded = true; }), true);
  assert.strictEqual(body.children.length, 1);
  assert.strictEqual(body.children[0].id, 'nautilus-error-fallback');
  const cardText = JSON.stringify(body.children[0],
    (k, v) => (k === 'parentNode' ? undefined : v));
  assert.ok(cardText.includes('Something went wrong'));
  assert.ok(cardText.includes('Reload page'));
  assert.strictEqual(reloaded, false, 'no reload until clicked');
  // Second error does not stack fallbacks.
  assert.strictEqual(boundary.showFallback(doc, () => {}), false);
  boundary._reset();
});

test('no duplicate top-level function definitions in server or lib', () => {
  const files = ['server.js',
    ...fs.readdirSync(path.join(root, 'lib'))
      .filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f)];
  for (const file of files) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    const names = [...src.matchAll(
      /(?:^|\n)(?:async )?function ([A-Za-z0-9_$]+)/g)].map((m) => m[1]);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    assert.deepStrictEqual(dupes, [],
      file + ' duplicate functions: ' + dupes.join(', '));
  }
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.strictEqual(
    (server.match(/function csvCell/g) || []).length, 1);
});

test('health and version identify the build, headers on every response', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-hard-'));
  const port = 34000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port),
      DATA_DIR: dataDir, DATABASE_URL: '', OPENAI_API_KEY: '',
      RENDER_GIT_COMMIT: 'abcdef1234567890',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); });
  const base = 'http://127.0.0.1:' + port;
  let health = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      health = await res.json();
      if (res.status === 200) break;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const pkg = require('../package.json');
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.version, pkg.version);
  assert.strictEqual(health.commit, 'abcdef123456');
  assert.ok(health.bootedAt);

  const version = await (await fetch(base + '/api/version')).json();
  assert.strictEqual(version.version, pkg.version);
  assert.strictEqual(version.commit, 'abcdef123456');

  for (const route of ['/login', '/api/health', '/no-such-page']) {
    const res = await fetch(base + route);
    assert.strictEqual(
      res.headers.get('x-content-type-options'), 'nosniff', route);
    assert.strictEqual(res.headers.get('x-frame-options'), 'DENY', route);
    assert.match(res.headers.get('content-security-policy') || '',
      /frame-ancestors 'none'/, route);
    assert.match(res.headers.get('referrer-policy') || '',
      /strict-origin/, route);
    await res.text();
  }
  const boundaryRes = await fetch(base + '/assets/error-boundary.js');
  assert.strictEqual(boundaryRes.status, 200);
  assert.match(await boundaryRes.text(), /NautilusErrorBoundary/);
});
