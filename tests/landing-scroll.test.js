// Landing scroll tests. Run: node --test tests/landing-scroll.test.js
// Refresh lands at the top unless the URL has a section hash.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function headScript() {
  const m = html.match(/<script>([\s\S]*?scrollRestoration[\s\S]*?)<\/script>/);
  assert.ok(m, 'scroll script present');
  return m[1];
}

function run(hash, navType) {
  const calls = { scrollTo: [], listeners: {}, replaced: [] };
  const location = { hash, pathname: '/', search: '' };
  const sandbox = {
    performance: { getEntriesByType: () => [{ type: navType || 'navigate' }] },
    history: { replaceState: (...a) => {
      calls.replaced.push(a); location.hash = '';
    } },
    window: {
      performance: { getEntriesByType: () => [{ type: navType || 'navigate' }] },
      location,
      history: { scrollRestoration: 'auto' },
      scrollTo: (x, y) => calls.scrollTo.push([x, y]),
      addEventListener: (type, fn) => { calls.listeners[type] = fn; },
    },
    document: {
      documentElement: { style: {} },
      addEventListener: (type, fn) => { calls.listeners['doc:' + type] = fn; },
    },
  };
  vm.runInNewContext(headScript(), sandbox);
  return { calls, sandbox };
}

test('scroll script runs in head, before the page paints', () => {
  const scriptAt = html.indexOf('scrollRestoration');
  assert.ok(scriptAt > -1 && scriptAt < html.indexOf('</head>'),
    'script is in head');
  assert.ok(scriptAt < html.indexOf('<style>'),
    'script runs before styles and body');
});

test('no hash: manual restoration and forced to top', () => {
  const { calls, sandbox } = run('');
  assert.strictEqual(sandbox.window.history.scrollRestoration, 'manual');
  assert.deepStrictEqual(calls.scrollTo, [[0, 0]]);
  calls.listeners['doc:DOMContentLoaded']();
  calls.listeners.load();
  assert.deepStrictEqual(calls.scrollTo, [[0, 0], [0, 0], [0, 0]]);
});

test('hash link: left alone so section links still land', () => {
  const { calls, sandbox } = run('#pricing');
  assert.strictEqual(sandbox.window.history.scrollRestoration, 'auto');
  assert.deepStrictEqual(calls.scrollTo, []);
});

test('refresh with anchor hash drops it and lands at top', () => {
  const { calls, sandbox } = run('#economics', 'reload');
  assert.deepStrictEqual(calls.replaced, [[null, '', '/']]);
  assert.strictEqual(sandbox.window.history.scrollRestoration, 'manual');
  assert.deepStrictEqual(calls.scrollTo, [[0, 0]]);
});

test('user scroll before load is not yanked back', () => {
  const { calls } = run('');
  calls.listeners.wheel();
  calls.listeners.load();
  assert.deepStrictEqual(calls.scrollTo, [[0, 0]]);
});

test('back-forward cache restore returns to top', () => {
  const { calls } = run('');
  calls.listeners.wheel();
  calls.listeners.pageshow({ persisted: true });
  assert.deepStrictEqual(calls.scrollTo, [[0, 0], [0, 0]]);
});

test('no em dashes in changed file', () => {
  assert.ok(!html.includes('\u2014'));
});
