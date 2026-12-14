// Inspect synthetic Login Flow captures. This check never sends credentials.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';

function screen(file) {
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
  return id => {
    const node = nodes.get(id);
    assert(node, `Missing ${id} in ${file}. Capture the visible screen with the software keyboard enabled.`);
    return node;
  };
}

const paths = process.argv.slice(2);
assert.equal(paths.length, 7, 'Capture email, Next, password, email code, Back, text code and completion in order.');
const [email, next, password, code, methods, text, done] = paths.map(screen);
assert.equal(email('Next:').enabled, true);
assert.equal(next('Go').enabled, false);
assert.equal(password('Go').enabled, true);
assert.equal(next('password').subrole, 'AXSecureTextField');
for (const id of ['email', 'password', 'sign-in-button']) {
  assert.deepEqual(next(id).frame, email(id).frame, `Next moved ${id}`);
  assert.deepEqual(password(id).frame, next(id).frame, `Typing moved ${id}`);
}
assert.equal(next('sign-in-button').enabled, false);
assert.equal(password('sign-in-button').enabled, true);
assert.equal(code('sign-in-title').AXLabel, 'Check Your Email');
assert(methods('method-0').enabled && methods('method-1').enabled);
assert.equal(text('sign-in-title').AXLabel, 'Check Your Messages');
for (const step of [code, text]) {
  const button = step('verify-button');
  assert(!button.enabled && step('resend').enabled);
  assert(button.frame.y + button.frame.height <= step('Toolbar').frame.y, 'The number pad accessory covers Verify.');
}
assert(done('preview-done'));
