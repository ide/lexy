// bun exact/lexy/scroll-layout.check.ts
// Verify every SafeScroll screen keeps clipped horizontal scrolling and document layout margins.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = import.meta.dirname;
const model = readFileSync(resolve(root, 'model.contract'), 'utf8');
const styleMatch = model.match(/style SafeScroll:\n((?:  .*\n)+)/);
assert(styleMatch, 'model.contract must define style SafeScroll');
const safeScroll = styleMatch[1];
assert(safeScroll.includes('box-sizing="border-box"'), 'SafeScroll must use border-box sizing');
assert(
  safeScroll.includes('padding-left="env(-exact-layout-margins-inset-left)"'),
  'SafeScroll must pad left with env(-exact-layout-margins-inset-left)',
);
assert(
  safeScroll.includes('padding-right="env(-exact-layout-margins-inset-right)"'),
  'SafeScroll must pad right with env(-exact-layout-margins-inset-right)',
);

const screens = [
  ['status.contract', 'status-scroll'],
  ['specs.contract', 'specs-scroll'],
  ['feedback.contract', 'feedback-scroll'],
  ['settings.contract', 'rename'],
  ['sign-in.contract', 'sign-in'],
  ['developer.contract', 'updates-panes-scroll'],
  ['developer.contract', 'preview-result'],
  ['developer.contract', 'performance-panes'],
] as const;

let checked = 0;
for (const [file, testId] of screens) {
  const source = readFileSync(resolve(root, file), 'utf8');
  const line = source.split('\n').find(row => row.includes(`testId="${testId}"`));
  assert(line, `${file} is missing scroll testId="${testId}"`);
  assert(line.includes('class=SafeScroll'), `${file} (${testId}) must use class=SafeScroll`);
  assert(line.includes('overflow-x="hidden"'), `${file} (${testId}) must keep overflow-x="hidden"`);
  checked += 1;
}

console.log(`PASS scroll-layout: SafeScroll margins and overflow-x="hidden" verified on ${checked} screens`);
