// Reading JSON whose shape Lexus decides: each reader answers an empty value for what it cannot use
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { epochMs, fromBase64url, hasReading, list, message, number, parse, record, text, toBase64url } from '../../lexy/wire';

test('a reader takes what it can use and answers empty for the rest', () => {
  for (const value of [undefined, null, [1], 'text', 5]) {
    assert.deepEqual(record(value), {});
  }
  assert.deepEqual([record({ a: 1 }), list([1]), list({ length: 1 })], [{ a: 1 }, [1], []]);
  assert.deepEqual([text('a'), text(5), text(0), text(true), text(null)], ['a', '5', '0', '', '']);
  // Lexus sends some readings with their unit
  assert.deepEqual([number(5), number('272.1 miles'), number('miles'), number(NaN), number(Infinity), number(null)], [5, 272.1, 0, 0, 0, 0]);
  assert.deepEqual([parse('{"a":1}'), parse('{')], [{ a: 1 }, null]);
  assert.deepEqual([message(new Error('why')), message('why')], ['why', 'why']);
});

test('a missing reading is told from a zero', () => {
  for (const [value, isReading] of [[0, true], ['0', true], ['35.5', true], ['', false], [' ', false], ['272.1 miles', false], [null, false], [NaN, false], [true, false]] as const) {
    assert.equal(hasReading(value), isReading, String(value));
  }
});

test('a time is in milliseconds, and zero when there is none', () => {
  assert.deepEqual([epochMs('2026-12-23T08:00:00Z'), epochMs('soon'), epochMs(''), epochMs(5)], [Date.parse('2026-12-23T08:00:00Z'), 0, 0, 0]);
});

test('base64url comes back whatever its bytes', () => {
  for (const [bytes, encoded] of [['\xfb\xff\xfe', '-__-'], ['a', 'YQ'], ['', '']]) {
    assert.deepEqual([toBase64url(bytes), fromBase64url(encoded)], [encoded, bytes]);
  }
});
