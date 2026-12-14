// bun exact/lexy/independent-reads.check.ts
import { strict as assert } from 'node:assert';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { NativeModule, Result, SQLCommand } from './app.contract.d.ts';
import { lexusRealm, memoryStorage, memoryStore, signIn as signInto } from './check-support';

type Request = { url: string; init: RequestInit; reply: (response: Response) => void };
const pending: Request[] = [];
let requested: (() => void) | undefined;
// Lexus's API answers when the check says; its identity host at once
const realm = lexusRealm((url: string, init: RequestInit): Promise<Response> => new Promise<Response>((resolve): void => {
  pending.push({ url, init, reply: resolve });
  requested?.();
}));
globalThis.fetch = realm.fetch as typeof fetch;
const { answer, readLog } = await import('./check-sources');

async function nextRequest(): Promise<Request> {
  if (pending.length === 0) {
    await new Promise<void>((resolve): void => { requested = resolve; });
  }
  return pending.shift()!;
}
function respond(request: Request, payload: unknown): void {
  request.reply(new Response(JSON.stringify({ payload }), { status: 200 }));
}
function tires(value: number): unknown {
  return { tirePressureStatus: 'normal', flTirePressure: { value, unit: 'psi' } };
}
function cars(nickName: string, vin = 'VIN1'): unknown {
  return [{ vin, nickName, region: 'US', asiCode: 'A', hwType: 'H' }];
}
function lane(request: Request, independent: boolean, path: string, method = 'GET'): void {
  assert.equal(new URL(request.url).pathname.endsWith(path), true);
  assert.equal(request.init.method, method);
  if (method === 'GET') {
    assert.equal(request.init.exactTimeout, 15000);
  }
  assert.deepEqual(request.init.exactIndependentHttp, independent ? { maxResponseBytes: 4 * 1024 * 1024 } : undefined);
}

const timeout = setTimeout((): never => { throw new Error('Independent read check did not finish within 5 seconds'); }, 5_000);
const store = memoryStore();
let writeGate: { entered: ReturnType<typeof Promise.withResolvers<void>>; released: ReturnType<typeof Promise.withResolvers<void>> } | null = null;
const { storage, database } = memoryStorage({
  beforeWrite: async (commands: SQLCommand[]): Promise<void> => {
    if (writeGate && commands.some(command => command.sql.startsWith('INSERT INTO cars'))) {
      const gate = writeGate;
      writeGate = null;
      gate.entered.resolve();
      await gate.released.promise;
    }
  },
});
const at = 1_790_900_000_000;
const signIn = (): Promise<void> => signInto(answer, store, storage);
const signedIn = async (): Promise<boolean> => ((await answer('session', [at], store, storage, null)) as { signedIn: boolean }).signedIn;
function savedName(): string | null {
  const row = database.query<{ car: string }, []>('SELECT car FROM cars').get();
  return row ? JSON.parse(row.car).nickName : null;
}
function savedPressure(vin = 'VIN1'): number {
  const row = database.query<{ answer: string }, [string]>("SELECT answer FROM readings WHERE kind = 'tires' AND vin = ?").get(vin);
  assert.ok(row);
  return JSON.parse(row.answer).tires[0].value;
}
function pauseGarageWrite(): NonNullable<typeof writeGate> {
  writeGate = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
  return writeGate;
}
await signIn();
const initial = answer('garage', [true, 0, at], store, storage, null);
const discovery = await nextRequest();
lane(discovery, true, '/vehicle/guid');
respond(discovery, cars('Initial'));
const car = (await initial).car;

const older = answer('tires', [car.vin, car, 1, at], store, storage, null);
const newer = answer('tires', [car.vin, car, 2, at + 1], store, storage, null);
const oldTires = await nextRequest();
const newTires = await nextRequest();
lane(oldTires, true, '/tires/pressure');
lane(newTires, true, '/tires/pressure');
respond(newTires, tires(35));
assert.equal((await newer).tires[0].value, 35);
respond(oldTires, tires(30));
assert.equal((await older).tires[0].value, 30);
assert.equal(savedPressure(), 35);

for (const incomplete of [{}, { tirePressureStatus: 'normal' }, { flTirePressure: { value: 30 } }]) {
  const refresh = answer('tires', [car.vin, car, 3, at + 2], store, storage, null);
  respond(await nextRequest(), incomplete);
  assert.deepEqual((await refresh).tires, [{ position: 'flTirePressure', value: 35, low: false }]);
  assert.equal(savedPressure(), 35);
}

// Reads for different cars must not invalidate each other's saved answers
const otherCar = { ...car, vin: 'VIN2' };
const firstCar = answer('tires', [car.vin, car, 3, at + 2], store, storage, null);
const secondCar = answer('tires', [otherCar.vin, otherCar, 3, at + 2], store, storage, null);
const firstRequest = await nextRequest();
const secondRequest = await nextRequest();
respond(secondRequest, tires(36));
await secondCar;
respond(firstRequest, tires(34));
await firstCar;
assert.equal(savedPressure('VIN1'), 34);
assert.equal(savedPressure('VIN2'), 36);

const prime = answer('prime', [car, at], store, storage, null);
const wake = await nextRequest();
lane(wake, false, '/refresh-status', 'POST');
respond(wake, {});
await prime;
const status = answer('status', [car.vin, car, 0, at], store, storage, null);
const snapshot = await nextRequest();
lane(snapshot, false, '/route/status');
respond(snapshot, { status: { telemetry: { fugage: { value: 62 }, rage: { value: 214 }, odo: { value: 12482 } }, occurrenceDate: '2026-10-01T10:00:00Z', vehicleStatus: [] } });
assert.equal((await status).ok, true);
const engineCar = { ...car, capabilities: ['remoteEngineStartStop'] };
const engine = answer('engine', [car.vin, engineCar, 0, at], store, storage, null);
const engineRequest = await nextRequest();
lane(engineRequest, true, '/engine-status');
respond(engineRequest, { status: '0', date: '', timer: 0 });
const stopped = await engine;
assert.equal(stopped.fetchedMs, at);
assert.deepEqual((await answer('savedVehicle', [], store, storage, null)).engine, stopped);

const started = answer('engine', [car.vin, engineCar, 1, at + 1], store, storage, null);
respond(await nextRequest(), { status: '1', timer: 20 });
const running = await started;
assert.equal(running.status, '1');
for (const malformed of [{}, { status: '' }, { status: 'unavailable' }]) {
  const refresh = answer('engine', [car.vin, engineCar, 2, at + 2], store, storage, null);
  respond(await nextRequest(), malformed);
  assert.deepEqual(await refresh, running, 'an unknown response cannot turn a running engine into a stopped one');
  assert.deepEqual((await answer('savedVehicle', [], store, storage, null)).engine, running);
}

// Older installations have no engine request timestamp in their saved reading
const legacy = { ok: true, status: '0', startedMs: 0, timer: 0 };
database.query('UPDATE readings SET answer = ? WHERE kind = ? AND vin = ?').run(JSON.stringify(legacy), 'engine', car.vin);
const restoredEngine = (await answer('savedVehicle', [], store, storage, null)).engine;
assert.deepEqual(restoredEngine, { ...legacy, fetchedMs: 0 });
const failedEngine = answer('engine', [car.vin, engineCar, 1, at + 1], store, storage, null);
(await nextRequest()).reply(new Response('{}', { status: 503 }));
assert.deepEqual(await failedEngine, { ...legacy, fetchedMs: 0 });

assert.equal((await answer('climate', ['', { ...car, vin: '' }, 0, at], store, storage, null)).ok, false);
assert.equal(pending.length, 0, 'Climate sends no HTTP before the car is known');
const settings = answer('climate', [car.vin, car, 0, at], store, storage, null);
const settingsRequest = await nextRequest();
lane(settingsRequest, true, '/climate-settings');
respond(settingsRequest, { settingsOn: true, temperature: 72, temperatureUnit: 'F', minTemp: 60, maxTemp: 85, tempInterval: 1, acOperations: [] });
const climate = await settings;
assert.equal(climate.ok, true);

// A read started before the car accepted a change can finish after the write
const staleClimate = answer('climate', [car.vin, car, 1, at + 1], store, storage, null);
const slowRead = await nextRequest();
const changeClimate = async (): Promise<Result<'setClimate'>> =>
  answer('setClimate', [car, climate.raw, false, 68, false, false, at + 2], store, storage, null);
const change = changeClimate();
const update = await nextRequest();
lane(update, false, '/climate-settings', 'PUT');
respond(update, {});
const accepted = await change;
assert.equal(accepted.ok, true);
respond(slowRead, JSON.parse(climate.raw));
await staleClimate;
assert.deepEqual((await answer('savedVehicle', [], store, storage, null)).climate, accepted);

const feedback: string[] = [];
const native: NativeModule = {
  available: true,
  call(request): Record<string, unknown> { feedback.push(String(request.style)); return {}; },
  async later(): Promise<Record<string, unknown>> { return {}; },
  watch(): void {},
};
for (const [statusCode, returnCode] of [[200, '000000'], [200, 'denied'], [503, '']] as const) {
  const command = answer('command', [car, 'door-lock', at], store, storage, native);
  const request = await nextRequest();
  lane(request, false, '/route/command', 'POST');
  request.reply(new Response(JSON.stringify({ payload: { returnCode } }), { status: statusCode }));
  const result = await command;
  assert.equal(result.ok, statusCode === 200);
  assert.deepEqual(feedback, [], 'The request handler leaves haptic timing to the screen');
}
await answer('feel', ['error'], store, storage, native);
assert.deepEqual(feedback, ['error'], 'The explicit feedback action owns one native haptic');

for (const source of ['spec', 'services'] as const) {
  const reading = answer(source, [car.vin, car, at], store, storage, null);
  const request = await nextRequest();
  lane(request, true, source === 'spec' ? '/vehicle-spec' : '/vehicle-subscriptions');
  respond(request, {});
  assert.equal((await reading).ok, true);
}

const oldGarage = answer('garage', [true, 1, at], store, storage, null);
const newGarage = answer('garage', [true, 2, at + 1], store, storage, null);
const oldDiscovery = await nextRequest();
const newDiscovery = await nextRequest();
respond(newDiscovery, cars('Current'));
assert.equal((await newGarage).car.nickName, 'Current');
respond(oldDiscovery, cars('Old'));
assert.equal((await oldGarage).car.nickName, 'Old');
assert.equal(savedName(), 'Current');

let observeRequests = 0;
const performanceModule: NativeModule = {
  available: true,
  call(): Record<string, unknown> { return {}; },
  async later(request): Promise<Record<string, unknown>> {
    if (request.op === 'observe') {
      observeRequests++;
      return { session: 'performance', metrics: [1, 3].map((time): Record<string, unknown> => ({ session: 'performance', time, category: 'navigation', name: 'tti', value: 0.1, route: '/settings', params: {} })) };
    }
    return {};
  },
  watch(): void {},
};
database.query('INSERT OR REPLACE INTO choices VALUES (?, ?)').run('developer', 'on');
database.query('INSERT OR REPLACE INTO choices VALUES (?, ?)').run('observe-cleared', '2');
// Hold the first transaction until the newer response is ready to save
const gate = pauseGarageWrite();
const beforeWrite = answer('garage', [true, 3, at + 2], store, storage, null);
respond(await nextRequest(), cars('Before'));
await gate.entered.promise;
const performanceRead = answer('observed', [200, 2, 1], store, storage, performanceModule);
await nextTurn();
assert.equal(observeRequests, 1, 'Performance queries Observe while a vehicle-cache write holds the database');
const performanceResult = await performanceRead;
assert.equal(performanceResult.ok, true, 'The metrics answer does not wait for that write');
assert.deepEqual(performanceResult.metrics.map((metric): number => metric.time), [3], 'Performance filters against its supplied clear-history cutoff');
const afterWrite = answer('garage', [true, 4, at + 3], store, storage, null);
respond(await nextRequest(), cars('After'));
// Drain response decoding so the second write reaches the held database queue
await nextTurn();
gate.released.resolve();
await Promise.all([beforeWrite, afterWrite]);
assert.equal(savedName(), 'After');
const developer = await answer('developerMode', [], store, storage, performanceModule);
assert.equal(developer.clearedAt, 2, 'Developer settings carry the persisted clear-history cutoff');
database.run("UPDATE choices SET value = 'off' WHERE key = 'developer'");
assert.equal((await answer('setDeveloperMode', [true], store, storage, performanceModule)).ok, true);
const enabled = await answer('developerMode', [], store, storage, performanceModule);
assert.equal(enabled.on, true);
assert.equal(enabled.clearedAt, 2, 'Enabling developer mode preserves the clear-history cutoff');
database.run('PRAGMA query_only = ON');
try {
  assert.equal((await answer('setDeveloperMode', [false], store, storage, performanceModule)).ok, false);
  assert.equal((await answer('developerMode', [], store, storage, performanceModule)).on, true);
} finally {
  database.run('PRAGMA query_only = OFF');
}

// Recheck freshness after waiting for another resource's transaction
const queuedGate = pauseGarageWrite();
const heldGarage = answer('garage', [true, 5, at + 4], store, storage, null);
respond(await nextRequest(), cars('Held'));
await queuedGate.entered.promise;
const queuedTires = answer('tires', [car.vin, car, 4, at + 3], store, storage, null);
respond(await nextRequest(), tires(33));
await nextTurn();
const failedTires = answer('tires', [car.vin, car, 5, at + 4], store, storage, null);
(await nextRequest()).reply(new Response('{}', { status: 503 }));
await nextTurn();
queuedGate.released.resolve();
await heldGarage;
assert.equal((await queuedTires).tires[0].value, 33);
assert.equal((await failedTires).tires[0].value, 34);
assert.equal(savedPressure(), 34);

const lateChange = changeClimate();
const lateClimateRequest = await nextRequest();
const signOutGate = pauseGarageWrite();
const readDuringSignOut = answer('garage', [true, 6, at + 5], store, storage, null);
respond(await nextRequest(), cars('Signing out'));
await signOutGate.entered.promise;
const signOut = answer('signOut', [at + 5], store, storage, null);
await nextTurn();
signOutGate.released.resolve();
await Promise.all([readDuringSignOut, signOut]);
respond(lateClimateRequest, {});
assert.equal((await lateChange).ok, false);
assert.equal(savedName(), null);
assert.equal(database.query<{ count: bigint }, []>('SELECT COUNT(*) AS count FROM readings').get()?.count, 0n);
assert.equal(await signedIn(), false);

await signIn();
const late = answer('garage', [true, 7, at + 6], store, storage, null);
const lateRequest = await nextRequest();
await answer('signOut', [at + 6], store, storage, null);
respond(lateRequest, cars('Late'));
await late;
assert.equal(savedName(), null);
// A sign-in after the sign-outs logs the time it happened, once the package has made its token's print
await signIn();
let logged = await readLog([200, 0], store, storage);
for (let i = 0; i < 100 && logged.events[0]?.kind !== 'signed in'; i++) {
  await new Promise(done => setTimeout(done, 10));
  logged = await readLog([200, 0], store, storage);
}
assert(logged.events[0]?.kind === 'signed in' && Number.isFinite(logged.events[0].at) && logged.events[0].at > 0, JSON.stringify(logged.events.slice(0, 2)));
assert.equal(pending.length, 0);

// A sign-out while a refresh is held: the package forgets the session only once that refresh lands, so a read made
// meanwhile still answers and saves; what it saved goes too, and the refreshed token is the one revoked
await signIn();
const refreshing = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
realm.hold = { entered: refreshing.resolve, released: released.promise };
const refused = answer('garage', [true, 8, at + 7], store, storage, null);
(await nextRequest()).reply(new Response('{}', { status: 403 }));
await refreshing.promise;
const signingOut = answer('signOut', [at + 8], store, storage, null);
await nextTurn();
const meanwhile = answer('garage', [true, 9, at + 8], store, storage, null);
respond(await nextRequest(), cars('Meanwhile'));
await meanwhile;
assert.equal(savedName(), 'Meanwhile', 'a read made while the sign-out waits for the refresh saves');
released.resolve();
// The refused read, asked again with the refreshed token
respond(await nextRequest(), cars('Refreshed'));
await Promise.all([refused, signingOut]);
assert.equal(savedName(), null);
assert.equal(database.query<{ count: bigint }, []>('SELECT COUNT(*) AS count FROM readings').get()?.count, 0n);
assert.equal(realm.revoked.at(-1), realm.refresh, 'the sign-out revoked the refreshed token');
assert.equal(await signedIn(), false);
assert.equal(pending.length, 0);
clearTimeout(timeout);
database.close();
console.log('PASS: HTTP lanes, newest saved reads, per-car isolation, queued writes, and sign-out during writes, HTTP and a refresh');
