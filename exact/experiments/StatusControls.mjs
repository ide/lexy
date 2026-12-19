// Inspect captures from the demo without dispatching commands to any vehicle.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';

function controls(file) {
  const views = new Map();
  function visit(nodes) {
    for (const node of nodes) {
      if (node.AXUniqueId && node.frame.width > 0) {
        views.set(node.AXUniqueId, node);
      }
      visit(node.children ?? []);
    }
  }
  visit(JSON.parse(readFileSync(file, 'utf8')));
  return id => {
    const view = views.get(id);
    assert(view, `Missing ${id} in ${file}. Capture the demo dashboard with no alert open.`);
    return view;
  };
}

function checkDoor(files) {
  const phases = [
    ['Unlocking', false, false, false],
    ['Unlocking', true, false, true],
    ['Unlocked', true, true, true],
  ];
  assert.equal(files.length, phases.length, 'Capture submission, acceptance and confirmation in order.');
  let lockFrame;
  for (const [index, file] of files.entries()) {
    const get = controls(file);
    const label = get('lock-label');
    assert.deepEqual([
      label.AXLabel, get('command-door-lock').enabled,
      get('command-door-unlock').enabled, get('command-engine-start').enabled,
    ], phases[index], file);
    lockFrame ??= label.frame;
    assert.deepEqual(label.frame, lockFrame, `The lock label moved in ${file}`);
  }
}

function checkClimate(file, on) {
  const get = controls(file);
  assert.equal(get('climate-switch').AXValue, on ? '1' : '0', file);
  for (const id of ['climate-temperature', 'defrost-front', 'defrost-rear']) {
    assert.equal(get(id).enabled, on, `${id} disagrees with the climate switch in ${file}`);
  }
  for (const id of ['synced-line', 'checked-line']) {
    const action = get(id);
    assert.equal(action.role, 'AXButton');
    assert(action.enabled);
    const label = action.children.find(child => child.role === 'AXStaticText');
    assert(label && Math.abs(action.frame.height - label.frame.height) < 1, `Unexpected space around ${id} in ${file}`);
    assert.equal(action.AXLabel, label.AXLabel, `Stale accessibility label for ${id} in ${file}`);
    assert.doesNotMatch(action.AXLabel, /unknown/i, `Missing demo time for ${id} in ${file}`);
  }
  const synced = get('synced-line').frame;
  const checked = get('checked-line').frame;
  const footer = get('synced').frame;
  assert(Math.abs(checked.y - (synced.y + synced.height) - 2) < 1, `Unexpected timestamp gap in ${file}`);
  assert(Math.abs(footer.y + footer.height - (checked.y + checked.height) - 16) < 1, `Unexpected footer bottom padding in ${file}`);
}

function checkEngine(files) {
  assert.equal(files.length, 3, 'Capture engine submission, acceptance and confirmation in order.');
  let indicator;
  for (const [index, file] of files.entries()) {
    const get = controls(file);
    const state = get('engine-state');
    const expected = index === 2 ? 'Started' : 'Starting';
    assert(state.children.some(node => node.AXLabel === expected), `Expected ${expected} in ${file}`);
    const action = get(index === 2 ? 'command-engine-stop' : 'command-engine-start');
    assert.equal(action.enabled, index === 2, file);
    assert.equal(get('command-door-lock').enabled, index > 0, file);
    indicator ??= state.frame;
    assert.deepEqual(state.frame, indicator, `The engine indicator moved in ${file}`);
  }
}

const [off, on, ...phases] = process.argv.slice(2);
assert(off && on, 'Pass climate off and on, then three AX captures each for Unlock and Start.');
checkClimate(off, false);
checkClimate(on, true);
checkDoor(phases.slice(0, 3));
checkEngine(phases.slice(3));
