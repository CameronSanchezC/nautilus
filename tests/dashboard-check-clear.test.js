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
    /function clearCheckedPhoto\(\)\{[\s\S]*?\n  \}\n  \/\/ The checked photo/);
  assert.ok(match, 'clearCheckedPhoto is present');
  return match[0].replace(/\n  \/\/ The checked photo$/, '');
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

test('photo moves right after a successful verdict, then upload clears', () => {
  const success = html.match(
    /completeScan\(box, function\(\)\{([\s\S]*?)\n        \}\);/);
  assert.ok(success, 'successful check callback is present');
  const renderAt = success[1].indexOf('renderVerdict(res.d.result, res.d.check);');
  const moveAt = success[1].indexOf('moveCheckedPhotoToResult();');
  const clearAt = success[1].indexOf('clearCheckedPhoto();');
  assert.ok(renderAt < moveAt && moveAt < clearAt,
    'verdict renders, photo moves to the right, then upload state clears');

  const runHandler = html.slice(html.indexOf('$("run").addEventListener'));
  const errorPath = runHandler.slice(
    runHandler.indexOf('if (!res.ok)'), runHandler.indexOf('completeScan(box'));
  const catchPath = runHandler.slice(
    runHandler.indexOf('.catch(function(err)'), runHandler.indexOf('.finally'));
  assert.ok(!errorPath.includes('clearCheckedPhoto();'),
    'server errors keep the photo for a retry');
  assert.ok(!catchPath.includes('clearCheckedPhoto();'),
    'connection errors keep the photo for a retry');
  assert.ok(!errorPath.includes('moveCheckedPhotoToResult();') &&
    !catchPath.includes('moveCheckedPhotoToResult();'),
    'errors do not move the photo beside a verdict');
  assert.ok(runHandler.includes('if (!scanBusy && imageData)'),
    'completion does not re-enable the button without a photo');
});

test('result photo is the existing preview moved into the verdict box, not saved', () => {
  const move = html.match(
    /function moveCheckedPhotoToResult\(\)\{[\s\S]*?\n  \}\n  window\.addEventListener\("pagehide"/);
  assert.ok(move, 'moveCheckedPhotoToResult is present');
  assert.ok(move[0].includes('drop.querySelector(".photo-preview img")'));
  assert.ok(move[0].includes('figure.appendChild(preview)'),
    'the same preview node moves instead of copying it');
  assert.ok(move[0].includes('$("verdict-box").prepend(figure)'),
    'photo lands at the top of the right-hand result box');
  assert.ok(move[0].includes('Nautilus does not save the photo'));
  assert.ok(!/localStorage|sessionStorage|fetch\(/.test(move[0]),
    'moving the photo stores and sends nothing');
  assert.ok(html.includes('.result-photo img{display:block;width:100%;max-height:320px;object-fit:contain'),
    'result photo fits the right panel without cropping');
});

test('result photo is removed rather than kept', () => {
  const remove = html.match(
    /function removeResultPhoto\(\)\{[\s\S]*?\n  \}\n  function moveCheckedPhotoToResult/);
  assert.ok(remove, 'removeResultPhoto is present');
  assert.ok(remove[0].includes('img.removeAttribute("src")'),
    'removal drops the in-page image data, not just the frame');
  assert.ok(remove[0].includes('photo.remove()'));
  assert.ok(html.includes('if (name !== "check") removeResultPhoto();'),
    'leaving the check section removes it');
  assert.ok(html.includes('function readFile(file){\n    removeResultPhoto();'),
    'choosing the next photo removes the previous result photo');
  assert.ok(html.includes('window.addEventListener("pagehide", removeResultPhoto);'));
  assert.ok(html.includes('remove.textContent = "Remove photo"'));
  assert.ok(html.includes('remove.addEventListener("click", removeResultPhoto)'));
});

test('a late downscale cannot restore a cleared photo', () => {
  assert.ok(html.includes('var selection = ++photoSelection;'));
  assert.ok(html.includes('if (selection !== photoSelection) return;'));
  assert.ok(html.includes('if (smaller && selection === photoSelection)'));
});

test('no em dashes in changed file', () => {
  assert.ok(!html.includes('\u2014'));
});
