// bun exact/lexy/scroll-layout.check.ts
// Verify SafeScroll styles, route margin preservation, and every SafeScroll screen declaration.
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = import.meta.dirname;
const model = readFileSync(resolve(root, 'model.contract'), 'utf8');
const styleMatch = model.match(/style SafeScroll:\n((?:  .*\n)+)/);
assert(styleMatch, 'model.contract must define style SafeScroll');
const safeScroll = styleMatch[1];
assert(safeScroll.includes('box-sizing="border-box"'), 'SafeScroll must use border-box sizing');
assert(
  safeScroll.includes('padding-left="var(--exact-layout-margins-inset-left, 0px)"'),
  'SafeScroll must pad left with var(--exact-layout-margins-inset-left, 0px)',
);
assert(
  safeScroll.includes('padding-right="var(--exact-layout-margins-inset-right, 0px)"'),
  'SafeScroll must pad right with var(--exact-layout-margins-inset-right, 0px)',
);

const app = readFileSync(resolve(root, 'app.contract'), 'utf8');
const routeLine = app.split('\n').find(row => row.includes('testId=`screen-${e.name}`'));
assert(routeLine, 'app.contract is missing route container testId=`screen-${e.name}`');
assert(
  routeLine.includes('-exact-preserves-superview-layout-margins="true"'),
  'app.contract route container must preserve controller superview layout margins',
);

const contractFiles = readdirSync(root)
  .filter(name => name.endsWith('.contract'))
  .sort();

let scrollCount = 0;
for (const file of contractFiles) {
  const lines = readFileSync(resolve(root, file), 'utf8').split('\n');
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.startsWith('scroll ') && trimmed.includes('class=SafeScroll')) {
      assert(
        trimmed.includes('overflow-x="hidden"'),
        `${file}:${index + 1} SafeScroll must keep overflow-x="hidden"`,
      );
      assert(
        trimmed.includes('-exact-preserves-superview-layout-margins="true"'),
        `${file}:${index + 1} SafeScroll must preserve superview layout margins`,
      );
      scrollCount += 1;
    }
    // Reject env(safe-area-inset-*) inside SafeScroll layouts to avoid double-counting UIKit safe areas
    assert(
      !trimmed.includes('env(safe-area-inset-'),
      `${file}:${index + 1} must not hardcode env(safe-area-inset-*) inside SafeScroll layouts`,
    );
  }
}

const signIn = readFileSync(resolve(root, 'sign-in.contract'), 'utf8');
const signInScroll = signIn.split('\n').find(row => row.includes('id="sign-in-scroll"'));
assert(signInScroll, 'sign-in.contract is missing id="sign-in-scroll"');
assert(
  signInScroll.includes('-exact-scroll-inset-adjustment="automatic"'),
  'sign-in-scroll must opt into UIKit automatic scroll inset adjustment when navigationBar="none"',
);

assert(scrollCount > 0, 'Expected at least one SafeScroll declaration across *.contract');

console.log(
  `PASS scroll-layout: checked ${scrollCount} SafeScroll declarations across ${contractFiles.length} contract files`,
);
