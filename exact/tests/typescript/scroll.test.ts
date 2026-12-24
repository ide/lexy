// Rules for the contracts' scroll views that show only in UIKit, on a phone turned sideways or an iPhone Duo
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const app = resolve(import.meta.dirname, '../../lexy');
const lines = readdirSync(app).filter(file => file.endsWith('.contract')).flatMap(file =>
  readFileSync(resolve(app, file), 'utf8').split('\n').map((text, i) => ({ text: text.trim(), at: `${file}:${i + 1}` })));

test('every scroll view takes its margins from UIKit, once', () => {
  const scrolls = lines.filter(({ text }) => text.startsWith('scroll ') && text.includes('class=SafeScroll'));
  assert(scrolls.length > 0);
  for (const { text, at } of scrolls) {
    // A hidden popover's text would otherwise make the page scroll sideways
    assert(text.includes('overflow-x="hidden"'), `${at} can scroll sideways`);
    assert(text.includes('-exact-preserves-superview-layout-margins="true"'), `${at} loses the margins of its screen`);
  }
  for (const { text, at } of lines) {
    assert(!text.includes('env(safe-area-inset-'), `${at} adds the safe area that UIKit adds already`);
  }
});

test('SafeScroll pads by the margins that UIKit gives it, inside its width', () => {
  const start = lines.findIndex(({ text }) => text === 'style SafeScroll:'), style = lines.slice(start + 1, lines.findIndex(({ text }, i) => i > start && text === ''));
  const has = (rule: string): boolean => style.some(({ text }) => text.includes(rule));
  assert(has('box-sizing="border-box"'));
  for (const side of ['left', 'right']) {
    assert(has(`padding-${side}="var(--exact-layout-margins-inset-${side}, 0px)"`), side);
  }
  assert(lines.some(({ text }) => text.includes('testId=`screen-${e.name}`') && text.includes('-exact-preserves-superview-layout-margins="true"')), 'the screens lose their controller\'s margins');
  // It has no navigation bar, from which the others take their insets
  assert(lines.some(({ text }) => text.includes('id="sign-in-scroll"') && text.includes('-exact-scroll-inset-adjustment="automatic"')), 'the sign-in scrolls under the status bar');
});
