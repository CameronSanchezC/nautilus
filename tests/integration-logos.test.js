// Integration tests. Run: node --test tests/integration-logos.test.js
// Only live integrations are shown: Gorgias plus API.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const index = read('public/index.html');
const dashboard = read('public/dashboard.html');
const plans = read('public/plans.html');

test('landing and dashboard show only Gorgias plus API', () => {
  const crm = index.slice(index.indexOf('id="crm"'), index.indexOf('id="economics"'));
  assert.ok(crm.includes('/assets/gorgias-logo.svg'));
  assert.ok(crm.includes('<h3>API</h3>'));
  assert.strictEqual((crm.match(/>Available</g) || []).length, 2);
  assert.ok(index.includes('Helpdesk integration and API are available on paid plans.'));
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
