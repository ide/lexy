// Checks that a form stays above the keyboard and clear of the hinge in each iPhone Duo posture. It reads captures, as the
// phone folds during one edit.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';

function checkForm(file, mode, form) {
  const nodes = new Map();
  function collect(items) {
    for (const item of items) {
      if (item.AXUniqueId && item.frame.width > 0) {
        nodes.set(item.AXUniqueId, item);
      }
      collect(item.children ?? []);
    }
  }
  collect(JSON.parse(readFileSync(file, 'utf8')));
  function bounds(id) {
    const item = nodes.get(id);
    assert(item, `${file} is missing ${id}. Check the visible route and software keyboard.`);
    return item.frame;
  }
  const screen = bounds('lexy');
  const keyboard = bounds('inputView');
  // The number pad's Done accessory can cover content above the keys.
  const bottom = Math.min(keyboard.y, nodes.get('Toolbar')?.frame.y ?? keyboard.y);
  const notices = ['sign-in-error', 'sign-in-info'].filter(id => nodes.has(id));
  for (const id of [...form, ...notices]) {
    const { x, y, width, height } = bounds(id);
    assert(x >= screen.x && x + width <= screen.x + screen.width, `${id} extends outside the display in ${file}`);
    assert(y >= screen.y && y + height <= bottom, `${id} is outside the area above the keyboard in ${file}`);
    const middle = screen.x + screen.width / 2;
    if (mode === 'book') {
      assert(x > middle, `${id} crosses the hinge in ${file}`);
    } else if (id === form[0]) {
      assert(x < middle && x + width > middle, `${id} stays on one panel in ${file}`);
    }
  }
  if (nodes.has('name-input')) {
    return nodes.get('name-input').AXValue;
  }
}

const [kind, flat, book, folded, tabletop] = process.argv.slice(2);
const forms = new Map([
  ['name', ['name-input', 'save-name']],
  ['login', ['email', 'password', 'sign-in-button']],
  ['code', ['code', 'resend', 'verify-button']],
]);
assert(forms.has(kind) && tabletop, 'Pass name, login or code followed by flat, book, folded and tabletop AXe JSON files.');
const values = [flat, book, folded, tabletop].map((file, index) =>
  checkForm(file, ['flat', 'book', 'folded', 'tabletop'][index], forms.get(kind))
);
if (kind === 'name') {
  assert(values[0] && values.every(value => value === values[0]), 'The vehicle draft is empty or changed during the fold.');
}
