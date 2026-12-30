// Admin customer drawer: Manage account grouping and button size.
// Run: node --test tests/admin-manage.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const admin = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');

test('manage account is grouped with danger zone last', () => {
  const plan = admin.indexOf('id="manage-plan-heading">Plan and usage');
  const security = admin.indexOf('id="manage-security-heading">Security');
  const danger = admin.indexOf('id="manage-danger-heading">Danger zone');
  const recent = admin.indexOf('"<h3>Recent checks</h3>"');
  assert.ok(plan > -1 && security > plan && danger > security,
    'Plan and usage, then Security, then Danger zone');
  assert.ok(recent > danger, 'danger zone is the last manage group');

  for (const line of [
    'class="manage-groups"',
    'class="manage-group manage-group-danger"',
    'aria-labelledby="manage-plan-heading"',
    'aria-labelledby="manage-security-heading"',
    'aria-labelledby="manage-danger-heading"',
    'id="reset-link-slot"',
  ]) assert.ok(admin.includes(line), line);

  // The reset link renders inside Security, before Danger zone.
  const slot = admin.indexOf('id="reset-link-slot"');
  assert.ok(slot > security && slot < danger,
    'reset link slot sits in the Security group');
});

test('manage buttons are small and consistent, handlers preserved', () => {
  for (const line of [
    'class="btn btn-sm" type="button" id="detail-set-plan"',
    'class="btn btn-ghost btn-sm" type="button" id="detail-reset-usage"',
    'class="btn btn-ghost btn-sm" type="button" id="detail-password-reset"',
    'class="btn btn-danger btn-sm" type="button" id="detail-suspend"',
    'class="btn btn-ghost btn-sm" type="button" id="detail-suspend"',
    'class="btn btn-danger btn-sm" type="button" id="detail-delete"',
    '$("detail-set-plan").addEventListener',
    '$("detail-reset-usage").addEventListener',
    '$("detail-password-reset").addEventListener',
    '$("detail-suspend").addEventListener',
    '$("detail-delete").addEventListener',
    '.manage-group .btn{min-height:38px;padding:8px 16px;font-size:13.5px',
    '.manage-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))',
    '@media(max-width:420px)',
  ]) assert.ok(admin.includes(line), line);

  // No manage control keeps the large default button size.
  const manage = admin.slice(admin.indexOf('"<h3>Manage account</h3>"'),
    admin.indexOf('"<h3>Recent checks</h3>"'));
  assert.ok(!/class="btn( btn-ghost| btn-danger)?" type="button" id="detail-/.test(manage),
    'every manage button uses btn-sm');
});

test('editable profile stays in the drawer', () => {
  for (const line of [
    'id="detail-name"',
    'id="detail-company"',
    'class="btn btn-ghost btn-sm" type="button" id="detail-save-profile"',
    '"/api/admin/users/" + encodeURIComponent(id) + "/profile"',
  ]) assert.ok(admin.includes(line), line);
  assert.ok(!admin.includes('—'), 'no em dash');
});
