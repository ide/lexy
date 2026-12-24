// The demo account, whose Lexus is in memory: no request leaves the app, and its session stays apart from a real one
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Result } from '../../lexy/app.contract.d.ts';
import { demoFetch } from '../../lexy/demo';
import { Phone, type Car } from './support';

const MINUTE = 60_000, HOUR = 60 * MINUTE;

async function signIn(phone: Phone, email = 'driver@example.com', password = 'any password'): Promise<{ ok: boolean; status: number; error: string }> {
  await phone.ask('useDemo', true);
  const { raw } = await phone.ask('authStart', 1, '');
  const named = await phone.ask('authAnswer', 1, '', raw, 'NameCallback', email);
  const passed = await phone.ask('authAnswer', 1, '', named.raw, 'PasswordCallback', password);
  return passed.done ? phone.ask('authFinish', 1, '', phone.now) : passed;
}

/** A phone signed in to the demo, with how long each request to it took */
async function demo(): Promise<{ phone: Phone; car: Car; waits: number[] }> {
  const phone = new Phone(), waits: number[] = [];
  phone.native = async ({ op, ms }) => {
    if (op === 'wait') {
      waits.push(ms as number);
    }
    return {};
  };
  assert.equal((await signIn(phone)).ok, true);
  assert.deepEqual(waits, [], 'signing in to the demo is one tap, and does not wait');
  const { car } = await phone.ask('garage', true, 0, phone.now);
  waits.length = 0;
  return { phone, car, waits };
}

const status = (phone: Phone, car: Car): Promise<Result<'status'>> => phone.ask('status', car.vin, car, 0, phone.now);
const refreshToken = (phone: Phone): string => JSON.parse(phone.keychain.get('lexy.demo.session')!).refreshToken;

test('any email and password sign in to the demo, and its session has a place of its own', async () => {
  const { phone, car } = await demo();
  const { signedIn, demo: isDemo, expiresAt } = await phone.ask('session', phone.now);
  assert.deepEqual([signedIn, isDemo, expiresAt, car.modelName], [true, true, phone.now + HOUR, 'IS 350']);
  assert.deepEqual([[...phone.keychain.keys()], phone.sent], [['lexy.demo', 'lexy.demo.session'], []]);
});

test('the demo refuses a password where a real account would', async () => {
  for (const [email, password, isTaken] of [
    ['driver@example.com', 'wrong', false], ['demo@example.com', 'any password', false], [' DEMO@example.com ', 'demo', true], ['driver@example.com', 'demo', true],
  ] as const) {
    const { ok, status, error } = await signIn(new Phone(), email, password);
    assert.deepEqual([ok, status], [isTaken, isTaken ? 200 : 401], email);
    assert.equal(error, isTaken ? '' : 'The email or password you entered is incorrect.');
  }
});

test('the reads of one refresh share a round trip', async () => {
  const { phone, car, waits } = await demo();
  const whole = await status(phone, car);
  assert.deepEqual([whole.ok, whole.fuel, whole.tripA, whole.occurredMs], [true, 62, 272.1, phone.now + 1000 - 90_000], 'the car last reported a while ago');
  const { tires } = await phone.ask('tires', car.vin, car, 0, phone.now);
  assert.deepEqual(tires.map(({ value, low }) => [value, low]), [[36, false], [36, false], [35, false], [32, true]]);
  assert.equal((await phone.ask('spec', car.vin, car, phone.now)).items.length > 0, true);
  assert.equal((await phone.ask('services', car.vin, car, phone.now)).items.length, 3);
  assert.deepEqual(waits, [1000]);
  await status(phone, car);
  assert.deepEqual(waits, [1000, 1000], 'a repeated read is a refresh of its own');
  phone.now += MINUTE;
  await phone.ask('engine', car.vin, car, 0, phone.now);
  await phone.ask('tires', car.vin, car, 1, phone.now);
  assert.equal(waits.length, 3);
});

test('the car acts on a command a while after accepting it, and the next read waits until it has', async () => {
  const { phone, car, waits } = await demo();
  const values = async (name: string): Promise<string> => {
    const { sections, occurredMs } = await status(phone, car);
    assert.equal(occurredMs, phone.now + 4000, 'the car reports as it acts');
    return sections.find(({ category, section }) => `${category}/${section}` === name)!.values.join(' ');
  };
  for (const [command, section, expected] of [
    ['door-unlock', 'Driver Side/Door', 'Closed Unlocked'], ['door-lock', 'Driver Side/Door', 'Closed Locked'], ['trunk-unlock', 'Other/Trunk', 'Open'], ['trunk-lock', 'Other/Trunk', 'Closed'],
  ]) {
    phone.now += MINUTE;
    waits.length = 0;
    assert.equal((await phone.ask('command', car, command, phone.now)).returnCode, '000000');
    assert.equal(await values(section), expected, command);
    assert.deepEqual(waits, [1000, 1000, 3000]);
  }
  for (const [command, running] of [['engine-start', '1'], ['engine-stop', '0']]) {
    phone.now += MINUTE;
    await phone.ask('command', car, command, phone.now);
    const engine = await phone.ask('engine', car.vin, car, 0, phone.now);
    assert.deepEqual([engine.status, engine.startedMs], [running, running === '1' ? phone.now + 4000 : 0]);
  }
  phone.now += MINUTE;
  await phone.ask('prime', car, phone.now, true);
  phone.now += 100;
  assert.equal((await status(phone, car)).occurredMs, phone.now - 100 + 1000, 'the car reports when it is asked to');
  assert.deepEqual(JSON.parse(phone.memory).demoCar.pending, [], 'the car would act on the same commands again');
});

test('a name and climate settings stay changed, until the server fails', async () => {
  const { phone, car } = await demo(), { raw } = await phone.ask('climate', car.vin, car, 0, phone.now);
  assert.equal((await phone.ask('setClimate', car, raw, false, 68, true, false, phone.now)).ok, true);
  assert.equal((await phone.ask('rename', car, 'Road Trip', phone.now)).ok, true);
  assert.deepEqual(await phone.ask('setDemoFailures', true), { ok: true, status: 200, error: '' });
  const refused = { ok: false, status: 500, error: 'The demo server is simulating an error.' };
  assert.deepEqual(await phone.ask('rename', car, 'Other', phone.now), refused);
  assert.equal((await phone.ask('setClimate', car, raw, true, 80, false, false, phone.now)).ok, false);
  assert.equal((await phone.ask('command', car, 'door-unlock', phone.now)).status, 500);
  const { on, temperature, frontEnabled } = await phone.ask('climate', car.vin, car, 1, phone.now);
  assert.deepEqual([on, temperature, frontEnabled, (await phone.ask('garage', true, 1, phone.now)).car.nickName], [false, 68, true, 'Road Trip']);
  await phone.ask('setDemoFailures', false);
  assert.equal((await phone.ask('rename', car, 'Other', phone.now)).ok, true);
});

test('an access token lasts an hour, and each renewal rotates the refresh token', async () => {
  const { phone, waits } = await demo(), first = refreshToken(phone);
  phone.now += HOUR - 1;
  await phone.ask('garage', true, 1, phone.now);
  assert.equal(refreshToken(phone), first);
  phone.now += 1;
  waits.length = 0;
  assert.equal((await phone.ask('garage', true, 2, phone.now)).ok, true);
  assert.deepEqual([refreshToken(phone), waits], [first.replace(/1$/, '2'), [1000, 1000]]);
  // A relaunch goes on with the session that was kept, whose token says when it was issued
  phone.relaunch();
  phone.now += HOUR / 2;
  await phone.ask('garage', true, 3, phone.now);
  assert.equal(refreshToken(phone), first.replace(/1$/, '2'));
  phone.now += HOUR;
  assert.equal((await phone.ask('garage', true, 4, phone.now)).ok, true);
  assert.equal(refreshToken(phone), first.replace(/1$/, '3'));
  assert.deepEqual(phone.sent, []);
});

test('the demo takes each refresh token once, as Lexus does', async () => {
  const { phone } = await demo(), first = phone.keychain.get('lexy.demo.session')!;
  for (const count of [1, 2]) {
    phone.now += HOUR;
    assert.equal((await phone.ask('garage', true, count, phone.now)).ok, true);
  }
  phone.keychain.set('lexy.demo.session', first);
  assert.equal((await phone.ask('garage', true, 3, phone.now)).ok, false);
  const { signedIn, error } = await phone.ask('session', phone.now);
  assert.deepEqual([signedIn, error], [false, 'The provider ended the session. Sign in again.']);
  // Another sign-in has tokens of its own
  await signIn(phone);
  phone.now += HOUR;
  assert.equal((await phone.ask('garage', true, 4, phone.now)).ok, true);
});

test('a sign-out leaves nothing of the demo for the next one', async () => {
  const { phone, car, waits } = await demo(), { raw } = await phone.ask('climate', car.vin, car, 0, phone.now);
  await phone.ask('rename', car, 'Previous name', phone.now);
  await phone.ask('command', car, 'door-unlock', phone.now);
  await phone.ask('setClimate', car, raw, false, 80, true, true, phone.now);
  await status(phone, car);
  await phone.ask('setDemoFailures', true);
  waits.length = 0;
  await phone.ask('signOut', phone.now);
  assert.deepEqual([[...phone.keychain], (await phone.ask('session', phone.now)).signedIn, waits], [[], false, []]);
  for (const table of ['cars', 'readings', 'closures']) {
    assert.deepEqual(phone.rows(`SELECT vin FROM ${table}`), [], table);
  }
  // The next sign-in has the same account and VIN
  await signIn(phone);
  assert.equal((await phone.ask('garage', true, 0, phone.now)).car.nickName, 'Demo Vehicle');
  const doors = (await status(phone, car)).sections.filter(({ section }) => section === 'Door');
  assert(doors.every(({ values }) => values.includes('Locked')));
  assert.deepEqual((({ on, temperature }) => [on, temperature])(await phone.ask('climate', car.vin, car, 0, phone.now)), [true, 72]);
  assert.equal((await phone.ask('rename', car, 'New name', phone.now)).ok, true, 'the server still simulates errors');
});

test('a request that the demo does not know says so', async () => {
  const { status, body } = await demoFetch('https://onecdn.telematicsct.com/new/path', { headers: {} });
  assert.deepEqual([status, JSON.parse(body)], [404, { message: 'The demo has no /new/path' }]);
});

test('leaving the demo goes back to Lexus', async () => {
  const phone = new Phone();
  for (const on of [true, false]) {
    assert.deepEqual(await phone.ask('useDemo', on), { ok: true, status: 200, error: '' });
  }
  await phone.signIn();
  assert.deepEqual([...phone.keychain.keys()], ['lexy.lexus']);
});
