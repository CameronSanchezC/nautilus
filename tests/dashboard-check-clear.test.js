// Dashboard checker photo clearing tests.
// Run: node --test tests/dashboard-check-clear.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');

function clearFunction() {
  const match = html.match(
    /function clearCheckedPhoto\(\)\{[\s\S]*?\n  \}\n  drop\.addEventListener/);
  assert.ok(match, 'clearCheckedPhoto is present');
  return match[0].replace(/\n  drop\.addEventListener$/, '');
}

test('clearing restores the upload prompt and removes the checked photo', () => {
  const removedClasses = [];
  const drop = {
    innerHTML: '<div class="photo-preview"><img src="data:image/jpeg;base64,abc"></div>',
    classList: { remove: (...names) => removedClasses.push(...names) },
  };
  const fileInput = { value: 'C:\\fakepath\\claim.jpg' };
  const run = { disabled: false, textContent: 'Checking…' };
  const sandbox = {
    drop,
    dropPrompt: '<strong>Drop the customer’s photo here</strong>',
    fileInput,
    photoSelection: 4,
    imageData: 'abc',
    imageMime: 'image/png',
    $: (id) => {
      assert.strictEqual(id, 'run');
      return run;
    },
  };

  vm.runInNewContext(clearFunction() + '\nclearCheckedPhoto();', sandbox);

  assert.strictEqual(sandbox.photoSelection, 5);
  assert.strictEqual(sandbox.imageData, null);
  assert.strictEqual(sandbox.imageMime, 'image/jpeg');
  assert.strictEqual(fileInput.value, '',
    'the same file can be selected again after clearing');
  assert.strictEqual(drop.innerHTML, sandbox.dropPrompt);
  assert.deepStrictEqual(removedClasses, ['drag', 'scanning']);
  assert.strictEqual(run.disabled, true);
  assert.strictEqual(run.textContent, 'Check this photo');
});

test('photo clears only after a successful verdict is rendered', () => {
  const success = html.match(
    /completeScan\(box, function\(\)\{([\s\S]*?)\n        \}\);/);
  assert.ok(success, 'successful check callback is present');
  assert.ok(success[1].indexOf('renderVerdict(res.d.result, res.d.check);') <
    success[1].indexOf('clearCheckedPhoto();'),
  'result renders before the photo is removed');

  const runHandler = html.slice(html.indexOf('$("run").addEventListener'));
  const errorPath = runHandler.slice(
    runHandler.indexOf('if (!res.ok)'), runHandler.indexOf('completeScan(box'));
  const catchPath = runHandler.slice(
    runHandler.indexOf('.catch(function(err)'), runHandler.indexOf('.finally'));
  assert.ok(!errorPath.includes('clearCheckedPhoto();'),
    'server errors keep the photo for a retry');
  assert.ok(!catchPath.includes('clearCheckedPhoto();'),
    'connection errors keep the photo for a retry');
  assert.ok(runHandler.includes('if (!scanBusy && imageData)'),
    'completion does not re-enable the button without a photo');
});

test('a late downscale cannot restore a cleared photo', () => {
  assert.ok(html.includes('var selection = ++photoSelection;'));
  assert.ok(html.includes('if (selection !== photoSelection) return;'));
  assert.ok(html.includes('if (smaller && selection === photoSelection)'));
});

test('no em dashes in changed file', () => {
  assert.ok(!html.includes('\u2014'));
});
