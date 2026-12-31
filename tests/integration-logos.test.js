// Integration logo tests. Run: node --test tests/integration-logos.test.js
// Official Zendesk and Kustomer logos, both labelled coming soon.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const index = read('public/index.html');
const dashboard = read('public/dashboard.html');

test('official logo asset files are present and well formed', () => {
  const zendesk = read('public/assets/zendesk-logo.svg');
  assert.ok(zendesk.includes('viewBox="0 0 78.4 56"'));
  assert.ok(zendesk.includes('fill="#11110D"'));
  assert.ok(!zendesk.includes('<script'));

  const kustomer = fs.readFileSync(
    path.join(root, 'public/assets/kustomer-logo.png'));
  assert.deepStrictEqual(
    [...kustomer.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.strictEqual(kustomer.readUInt32BE(16), 2214);
  assert.strictEqual(kustomer.readUInt32BE(20), 401);
});

test('landing shows both logos as coming soon', () => {
  const crm = index.slice(
    index.indexOf('id="crm"'), index.indexOf('id="economics"'));
  for (const [src, alt] of [
    ['/assets/zendesk-logo.svg', 'Zendesk'],
    ['/assets/kustomer-logo.png', 'Kustomer'],
  ]) {
    const at = crm.indexOf(src);
    assert.ok(at >= 0, src);
    assert.ok(crm.includes('alt="' + alt + '"'), alt + ' alt text');
    assert.ok(crm.slice(at, at + 300).includes('Coming soon'),
      alt + ' labelled coming soon');
  }
  assert.ok(!crm.includes('>Z</span>Zendesk'), 'no letter tile left');
  assert.ok(!/waitlist/i.test(index), 'no waitlist form on landing');
});

test('dashboard shows both logos as coming soon', () => {
  for (const name of ['zendesk', 'kustomer']) {
    assert.ok(dashboard.includes('id="int-head-' + name + '"'), name);
    assert.ok(dashboard.includes('id="int-panel-' + name + '"'), name);
  }
  assert.ok(dashboard.includes('src="/assets/zendesk-logo.svg"'));
  assert.ok(dashboard.includes('src="/assets/kustomer-logo.png"'));
  assert.ok(dashboard.includes('.int-mark.int-logo'));
});

test('only Gorgias, Zendesk, Kustomer plus API remain', () => {
  for (const gone of ['Salesforce', 'HubSpot', 'Intercom', 'Freshdesk']) {
    assert.ok(!index.includes(gone), gone + ' off landing');
    assert.ok(!dashboard.includes(gone), gone + ' off dashboard');
  }
  assert.ok(index.includes('Zendesk and Kustomer are coming soon.'));
  assert.ok(index.includes('Gorgias and API are available.'));
});

test('no em dashes in changed files', () => {
  for (const text of [index, dashboard,
    read('public/assets/zendesk-logo.svg')]) {
    assert.ok(!text.includes('\u2014'));
  }
});
