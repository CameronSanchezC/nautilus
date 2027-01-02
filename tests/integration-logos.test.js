// Integration tests. Run: node --test tests/integration-logos.test.js
// Landing leads with generic help desk copy; Gorgias is the live
// integration example, plus API.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const index = read('public/index.html');
const dashboard = read('public/dashboard.html');
const plans = read('public/plans.html');

test('landing leads help desk, Gorgias as live example, plus API', () => {
  const crm = index.slice(index.indexOf('id="crm"'), index.indexOf('id="economics"'));
  assert.ok(crm.includes('<h3>Help desk</h3>'));
  assert.ok(crm.includes('Available today in Gorgias.'));
  assert.ok(!crm.includes('/assets/gorgias-logo.svg'));
  assert.ok(crm.includes('<h3>API</h3>'));
  assert.strictEqual((crm.match(/>Available</g) || []).length, 2);
  assert.ok(index.includes('Help desk integration and API are available on paid plans.'));
  assert.ok(index.includes('Gorgias is the live help desk integration today.'));
  // Visible copy only: the FAQ structured data mirrors the visible
  // FAQ answer, so it repeats the name once for search engines.
  const visible = index.replace(
    /<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '');
  assert.strictEqual((visible.match(/Gorgias/g) || []).length, 2,
    'Gorgias only as integration example/detail on landing');
  assert.ok(dashboard.includes('id="int-head-gorgias"'));
  assert.ok(dashboard.includes('id="int-head-generic-api"'));
});

test('removed coming-soon integrations stay removed everywhere', () => {
  for (const text of [index, dashboard, plans]) {
    assert.ok(!/zendesk|kustomer/i.test(text));
    assert.ok(!/coming soon/i.test(text));
  }
  for (const asset of ['public/assets/zendesk-logo.svg',
    'public/assets/kustomer-logo.png']) {
    assert.ok(!fs.existsSync(path.join(root, asset)), asset + ' deleted');
  }
  for (const gone of ['Salesforce', 'HubSpot', 'Intercom', 'Freshdesk']) {
    assert.ok(!index.includes(gone), gone + ' off landing');
    assert.ok(!dashboard.includes(gone), gone + ' off dashboard');
  }
});

test('no em dashes in changed files', () => {
  for (const text of [index, dashboard, plans]) {
    assert.ok(!text.includes('\u2014'));
  }
});
