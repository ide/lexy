// The phone's own services: maps apps, links, addresses, the choices that stay on the phone, and the timings of its screens
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Json } from '../../lexy/wire';
import { Phone } from './support';

/** Has the phone's native module answer each `op` from `answers`, and keeps what it was asked */
function answering(phone: Phone, answers: Record<string, Json | Error>): Json[] {
  const asked: Json[] = [];
  phone.native = async request => {
    asked.push(request);
    const answer = answers[String(request.op)] ?? {};
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return asked;
}

const failure = new Error('Unavailable');

// --- Maps

test('the chosen maps app stays the choice while it is installed', async () => {
  const phone = new Phone(), installed = { apple: true, google: true, waze: true };
  const provider = async (found: Json | Error): Promise<string> => {
    answering(phone, { installed: found });
    return (await phone.ask('mapsApp', 0)).provider;
  };
  assert.deepEqual(await phone.ask('mapsApp', 0), { provider: '', ...installed });
  assert.equal((await phone.ask('setMapsApp', 'google')).provider, 'google');
  assert.equal(await provider(failure), 'google', 'a probe that failed cleared the choice');
  assert.deepEqual(await phone.ask('mapsApp', 0), { provider: 'google', apple: true, google: false, waze: false });
  await phone.ask('signOut', phone.now);
  assert.equal(await provider(installed), 'google', 'the choice is the phone\'s, not the account\'s');
  assert.equal(await provider(installed), 'google');
  answering(phone, { installed: { ...installed, google: false } });
  assert.deepEqual(await phone.ask('mapsApp', 0), { provider: '', apple: true, google: false, waze: true });
  assert.equal(await provider(installed), '', 'an app that is installed again was not asked about again');
  assert.equal(await provider(failure), '');
});

test('a choice that cannot be written fails and changes nothing', async () => {
  const phone = new Phone();
  await phone.ask('setMapsApp', 'google');
  phone.isFull = commands => commands.some(({ params }) => params?.[0] === 'maps');
  await assert.rejects(phone.ask('setMapsApp', 'apple'), /The disk is full/);
  phone.isFull = () => false;
  assert.equal((await phone.ask('mapsApp', 0)).provider, 'google');
});

test('the choice that early builds kept in the Keychain counts until it is made again', async () => {
  const phone = new Phone();
  phone.keychain.set('lexy.maps', 'waze');
  assert.equal((await phone.ask('mapsApp', 0)).provider, 'waze');
  answering(phone, { installed: { apple: true } });
  assert.equal((await phone.ask('mapsApp', 0)).provider, '');
  phone.native = new Phone().native;
  assert.equal((await phone.ask('mapsApp', 0)).provider, '');
});

test('the car\'s place opens in the app, or else on its web page', async () => {
  const phone = new Phone();
  for (const [provider, links] of [
    ['google', ['comgooglemaps://?q=37.3,-122(My%20%26%20Car)&center=37.3,-122', 'https://www.google.com/maps/search/?api=1&query=37.3,-122']],
    ['waze', ['waze://?ll=37.3,-122&navigate=yes', 'https://waze.com/ul?ll=37.3,-122&navigate=yes']],
    ['apple', ['maps://?ll=37.3,-122&q=My%20%26%20Car', 'https://maps.apple.com/?ll=37.3,-122&q=My%20%26%20Car']],
  ] as const) {
    let asked = answering(phone, { open: { opened: true } });
    assert.deepEqual(await phone.ask('openMaps', provider, 37.3, -122, 'My & Car'), { ok: true, error: '' });
    assert.deepEqual(asked, [{ op: 'open', url: links[0] }]);
    for (const answer of [failure, { opened: false }]) {
      asked = answering(phone, { open: answer });
      const { ok, error } = await phone.ask('openMaps', provider, 37.3, -122, 'My & Car');
      assert.deepEqual([ok, asked.map(({ url }) => url)], [false, links]);
      assert.match(error, /^The app didn’t open your vehicle’s location/);
    }
  }
});

test('an address is only looked up for a place, and is empty without one', async () => {
  const phone = new Phone(), asked = answering(phone, { geocode: { line: '1 Infinite Loop' } });
  assert.deepEqual([await phone.ask('address', 0, 0), asked], [{ line: '' }, []]);
  assert.deepEqual(await phone.ask('address', 37.3, 0), { line: '1 Infinite Loop' });
  answering(phone, { geocode: failure });
  assert.deepEqual(await phone.ask('address', 0, -122), { line: '' });
});

// --- Links, the clipboard and haptics

test('a link, a copy and a haptic say whether they worked', async () => {
  const phone = new Phone(), asked = answering(phone, { link: { opened: true } });
  assert.deepEqual(await phone.ask('launchLink', 'https://expo.dev'), { ok: true, error: '' });
  assert.deepEqual(await phone.ask('copyReport', 'a report'), { ok: true, error: '' });
  assert.deepEqual(await phone.ask('feel', 'success'), { ok: true, error: '' });
  assert.deepEqual(asked, [{ op: 'link', url: 'https://expo.dev' }, { op: 'copy', text: 'a report' }, { op: 'haptic', style: 'success' }]);
  answering(phone, { copy: failure, haptic: failure });
  assert.deepEqual(await phone.ask('launchLink', 'https://expo.dev'), { ok: false, error: 'The device could not open this link.' });
  await assert.rejects(phone.ask('copyReport', 'a report'), /Unavailable/);
  assert.equal((await phone.ask('feel', 'success')).ok, true, 'a haptic that fails is no failure');
});

// --- Developer mode

test('developer mode stays as it was left, and says when it cannot', async () => {
  const phone = new Phone();
  assert.deepEqual(await phone.ask('developerMode'), { on: false, clearedAt: 0, device: '' });
  answering(phone, { device: { model: 'iPad' } });
  assert.deepEqual(await phone.ask('setDeveloperMode', true), { ok: true, status: 200, error: '' });
  phone.relaunch();
  assert.deepEqual(await phone.ask('developerMode'), { on: true, clearedAt: 0, device: 'iPad' });
  phone.isFull = () => true;
  const { ok, status, error } = await phone.ask('setDeveloperMode', false);
  assert.deepEqual([ok, status, error.startsWith('Lexy couldn’t write its settings on this device.')], [false, 0, true]);
  phone.isFull = () => false;
  answering(phone, { device: failure });
  assert.deepEqual(await phone.ask('developerMode'), { on: true, clearedAt: 0, device: 'iPhone' });
  await phone.ask('setDeveloperMode', false);
  assert.equal((await phone.ask('developerMode')).on, false);
  phone.database.exec('DROP TABLE choices');
  assert.equal((await phone.ask('developerMode')).on, false);
});

test('the wall clock answers without a turn', async () => {
  const phone = new Phone();
  assert.equal(await phone.ask('wallClock'), phone.now);
  assert.equal(phone.memory, '');
});

// --- Performance

const sample = (time: number, value: number, fields: Json = {}): Json => ({ session: 's2', time, category: 'appStartup', name: 'TICK', value, route: 'status', ...fields });

test('Performance shows the launches with their medians, and the latest one', async () => {
  const phone = new Phone();
  await phone.ask('session', phone.now);
  const metrics = [
    sample(9, 0.4), sample(8, 0.2, { category: 'navigation', route: 'settings' }), sample(7, 1, { session: 's1' }), sample(6, 0.1, { session: 's1' }), sample(5, 0.7, { session: 's1', name: 'OTHER' }),
  ];
  const asked = answering(phone, { observe: { session: 's3', metrics } });
  const { ok, session, launch, latest, summary, metrics: shown } = await phone.ask('observed', 0, 1);
  assert.deepEqual(asked, [{ op: 'observe', limit: 200 }]);
  assert.deepEqual([ok, session, launch, latest.map(({ time }) => time), shown.map(({ route }) => route)], [true, 's3', 's2', [9], ['', 'settings', '', '', '']]);
  assert.deepEqual(summary, [{ name: 'TICK', count: 3, median: 0.4 }, { name: 'OTHER', count: 1, median: 0.7 }]);
  const even = await phone.ask('observed', 6, 1);
  assert.deepEqual([even.summary, even.metrics.length], [[{ name: 'TICK', count: 2, median: 0.7 }], 3]);
  assert.deepEqual((await phone.ask('observed', 9, 1)).launch, 's3', 'nothing is left to show of an earlier launch');
});

test('Clear hides the samples so far, also after a relaunch', async () => {
  const phone = new Phone(), asked = answering(phone, { observe: { session: 's', metrics: [sample(9, 1), sample(8, 1)] } });
  assert.deepEqual(await phone.ask('clearObserved'), { ok: true, clearedAt: 9 });
  assert.deepEqual(asked, [{ op: 'observe', limit: 1 }]);
  phone.relaunch();
  assert.equal((await phone.ask('developerMode')).clearedAt, 9);
  answering(phone, { observe: { session: 's', metrics: [] } });
  assert.deepEqual(await phone.ask('clearObserved'), { ok: true, clearedAt: 0 });
  assert.equal((await phone.ask('developerMode')).clearedAt, 9);
  answering(phone, { observe: failure });
  assert.deepEqual(await phone.ask('clearObserved'), { ok: false, clearedAt: 0 });
});

test('reading the samples logs how long it took, or that it failed', async () => {
  const phone = new Phone();
  await phone.ask('session', phone.now);
  phone.native = async () => {
    phone.now += 100;
    return { session: 's', metrics: [sample(9, 1)] };
  };
  await phone.ask('observed', 0, 1);
  assert.deepEqual((await phone.log())[0], { at: phone.now - 100, kind: 'performance data', detail: 'ready; total=100 ms; Observe=100 ms; processing=0 ms; rows=1' });
  phone.native = async () => {
    phone.now += 50;
    throw failure;
  };
  assert.deepEqual(await phone.ask('observed', 0, 1), { ok: false, session: '', launch: '', latest: [], metrics: [], summary: [] });
  assert.deepEqual((await phone.log())[0], { at: phone.now - 50, kind: 'performance data', detail: 'failed; total=50 ms; Observe=50 ms; processing=unavailable; rows=0' });
});
