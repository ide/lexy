// bun exact/lexy/session-log.check.ts
// Drives app.ts's session sources over real SQLite against a fake Lexus realm
// and checks the session log they keep from @exact/oauth's events: what each
// says, that it outlives sign-out, that it tells a lost Keychain item from a
// sign-out, that it holds no token, that it keeps the newest 200 session events
// and apart from them the newest 100 diagnostics, that it explains the first
// launch after an earlier build's session, and that it tells a refresh with no
// reply from one with an unusable reply.
import { strict as assert } from 'node:assert';
import type { NativeModule } from './app.contract.d.ts';
import { gateway, lexusRealm, memoryStorage, memoryStore, signIn } from './check-support';

const timeout = setTimeout((): never => { throw new Error('Session log check did not finish within 10 seconds'); }, 10_000);
const gate = gateway();
const realm = lexusRealm(gate.answer);
globalThis.fetch = realm.fetch as typeof fetch;

const { answer } = await import('./check-sources.ts');
const { storage, database } = memoryStorage();
const store = memoryStore();
const now = 1_790_900_000_000;
type Log = { ok: boolean; signedInAt: number; refreshes: number; lastRefreshAt: number; events: { at: number; kind: string; detail: string }[] };
const log = (): Promise<Log> => answer('sessionLog', [300, 1], store, storage, null) as Promise<Log>;
const DIAGNOSTICS = ['vehicle state', 'performance data'];
const sessionEvents = (l: Log): string[] => l.events.filter(e => !DIAGNOSTICS.includes(e.kind)).map(e => `${e.at} ${e.kind}: ${e.detail}`);
const kinds = (l: Log): string[] => l.events.map(e => e.kind);
// The package says what happened once a token's print is made: wait, a
// second at most, for the log to hold `n` events, or for `kind` to be the newest
const logged = async (n: number, kind?: string, detail?: string): Promise<Log> => {
  for (let i = 0; i < 200; i++) {
    const l = await log();
    if (kind ? l.events[0]?.kind === kind && (detail === undefined || l.events[0]?.detail === detail) : l.events.length >= n) return l;
    await Bun.sleep(5);
  }
  throw new Error(`the session log never held ${kind ?? `${n} events`}: ${kinds(await log()).slice(0, 12).join(', ')}`);
};
const session = async (): Promise<boolean> => (await answer('session', [now], store, storage, null)).signedIn;
const garage = (rev: number): Promise<unknown> => answer('garage', [true, rev, now], store, storage, null);

// 1. A launch with nothing saved logs a lost session once.
assert.equal(await session(), false);
assert.equal(await session(), false);
assert.deepEqual(kinds(await logged(1)), ['no saved session']);
console.log('1 a launch with nothing saved is logged once');

// 2. A sign-in, then a refresh the gateway's 403 started: the refresh names
// both tokens by their prints.
await signIn(answer, store, storage, now);
let l = await logged(2);
assert.equal(l.events[0].kind, 'signed in');
assert.match(l.events[0].detail, /^refresh token [0-9a-f]{6}$/);
gate.expired.add('Bearer a-r1');
await garage(0);
l = await logged(3);
assert.equal(l.events[0].kind, 'refreshed');
assert.match(l.events[0].detail, /^sent [0-9a-f]{6}, got [0-9a-f]{6}; the access token lasts 3600 s$/);
assert.equal(l.events[0].detail.slice(5, 11), l.events[1].detail.slice(14), 'the refresh sent the token the sign-in kept');
assert.equal(l.refreshes, 1);
assert.equal(l.signedInAt, now);
console.log('2 a sign-in and a refresh are logged, the refresh with both token prints');

// 3. A refresh that gets no reply says so.
gate.expired.add('Bearer a-r2');
realm.next = 'throw';
await garage(1);
l = await logged(4);
assert.equal(l.events[0].kind, 'refresh failed');
assert.match(l.events[0].detail, /^sent [0-9a-f]{6}; no reply/);
console.log('3 a refresh with no reply is logged as such');

// 4. A read the gateway refuses again after a refresh names its path.
gate.refuseAll = true;
await garage(2);
l = await logged(6);
assert.deepEqual(kinds(l).slice(0, 2), ['request refused', 'refreshed']);
assert.equal(l.events[0].detail, 'HTTP 403 on /oneapi/v2/vehicle/guid');
gate.refuseAll = false;
console.log('4 a refused request is logged with its path');

// 5. Lexus refusing the refresh token deletes the session, and the next
// launch is not a lost one.
gate.expired.add('Bearer a-r3');
realm.next = { status: 400, body: { error: 'invalid_grant' } };
await garage(3);
l = await logged(7);
assert.equal(l.events[0].kind, 'session deleted');
assert.equal(l.events[0].detail, 'the session ended (invalid_grant)');
assert.equal(await session(), false);
assert.equal((await log()).events.length, 7, 'a session Lexus ended was logged as lost');
console.log('5 a refused refresh token is logged, and its sign-out explains the next launch');

// 6. Signing out is logged, explains the next launch, and keeps the log.
await signIn(answer, store, storage, now);
await answer('signOut', [now], store, storage, null);
l = await logged(9);
assert.deepEqual(kinds(l).slice(0, 2), ['signed out', 'signed in']);
assert.equal(await session(), false);
assert.equal((await log()).events.length, 9, 'a launch after a sign-out was logged as a lost session');
console.log('6 sign-out is logged, explains the next launch, and the log outlives it');

// 7. No token, account or address appears anywhere in it.
const details = database.prepare('SELECT detail FROM session_log').values().map(row => String(row[0]));
assert.equal(details.some(d => /\b(a-)?r\d+\b|sso-token|test-code|@|example/.test(d)), false, `a secret reached the session log: ${details.join(' | ')}`);
console.log('7 the log holds no token, account or address');

// 8. Only the newest 200 session events and the newest 100 diagnostics are kept,
// from the first write after an earlier build's log held more.
for (let i = 0; i < 250; i++) {
  database.prepare('INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)').run(now, 'filler', String(i));
  database.prepare('INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)').run(now, 'performance data', String(i));
}
await signIn(answer, store, storage, now);
await logged(0, 'signed in');
const counted = (where: string): number => Number(database.prepare(`SELECT count(*) FROM session_log WHERE ${where}`).values()[0][0]);
assert.deepEqual([counted("kind NOT IN ('vehicle state', 'performance data')"), counted("kind IN ('vehicle state', 'performance data')")], [200, 100]);
console.log('8 the log keeps the newest 200 session events and the newest 100 diagnostics');

// 9. A session an earlier build kept is forgotten at the first launch, with
// the vehicle data it read, which is logged as a sign-out, not as a lost session.
await answer('signOut', [now], store, storage, null);
await logged(0, 'signed out');
store.set('lexy.session', JSON.stringify({ refreshToken: 'r-old', accessToken: 'a-old' }));
store.set('lexy.demo', '1');
database.prepare("INSERT INTO cars (account, vin, position, car) VALUES ('old', 'VIN0', 0, '{}')").run();
database.prepare("INSERT INTO readings VALUES ('VIN0', 'tires', '{}')").run();
database.prepare("INSERT INTO closures VALUES ('VIN0', 'door', 'front-left', 0, 'closed', 1, 'locked', 1)").run();
assert.equal(await session(), false);
assert.equal(await session(), false);
assert.deepEqual([store.get('lexy.session'), store.get('lexy.demo')], [null, null], "the earlier build's session or demo mode is still kept");
for (const table of ['cars', 'readings', 'closures']) {
  assert.equal(Number(database.prepare(`SELECT count(*) FROM ${table}`).values()[0][0]), 0, `the earlier account's ${table} are still kept`);
}
const earlier = 'this build keeps the session differently: sign in again';
l = await log();
assert.deepEqual(l.events.slice(0, 2).map(e => [e.kind, e.detail]), [['signed out', earlier], ['signed out', 'from Settings']]);
console.log("9 an earlier build's session and vehicle data (cars, readings, closures) are forgotten at launch, logged as a sign-out");

// 10. A refresh answered with a token reply the package cannot use says so, not that no reply came.
await signIn(answer, store, storage, now);
gate.refuseAll = true;
realm.next = { status: 200, body: { token_type: 'Bearer' } };
await garage(4);
gate.refuseAll = false;
l = await logged(0, 'refresh failed');
assert.match(l.events[0].detail, /^sent [0-9a-f]{6}; an unusable reply invalid_response$/);
console.log('10 a refresh with an unusable reply is logged as such');

// Read the log after each kind of brief warning has already gone. Each entry
// names the warning by its banner's title (model.contract `warningTitle`).
for (const [delay, visibility, online, warning, pending, code, failed] of [
  [0, 'hidden', true, '', false, 200, false],
  [100, 'visible', false, "You're offline", false, 0, true],
  [600, 'visible', true, '', false, 200, false],
  [1000, 'visible', true, 'Couldn’t refresh', false, 503, true],
  [1500, 'visible', true, '', true, 503, true],
  [2000, 'visible', true, 'Lexus didn’t accept your sign-in', false, 401, true],
  [2500, 'visible', true, '', false, 200, false],
] as const) {
  await answer('logVehicleState', ['status', 'live', visibility, online, warning, false, pending, true, 200, code, failed, now, now + delay], store, storage, null);
}
l = await log();
const vehicle = l.events.filter(e => e.kind === 'vehicle state').reverse();
assert.deepEqual(vehicle.map(e => e.at - now), [0, 100, 600, 1000, 1500, 2000, 2500]);
assert.match(vehicle[0].detail, /page=hidden; online=true; warning=none/);
assert.match(vehicle[1].detail, /page=visible; online=false; warning=You're offline;.*status=failed \(no HTTP status\)/);
assert.match(vehicle[2].detail, /online=true; warning=none/);
assert.match(vehicle[3].detail, /warning=Couldn’t refresh;.*status=failed \(HTTP 503\)/);
assert.match(vehicle[4].detail, /warning=none;.*status=pending \(HTTP 503\)/);
assert.match(vehicle[5].detail, /warning=Lexus didn’t accept your sign-in;.*status=failed \(HTTP 401\)/);
assert.match(vehicle[6].detail, /status=ready \(HTTP 200\); data age=2500 ms/);
assert.equal(sessionEvents(l).length, 200, 'the vehicle entries took a session event\'s place');
await answer('signOut', [now + 3000], store, storage, null);
assert.equal((await log()).events.filter(e => e.kind === 'vehicle state').length, vehicle.length, 'sign-out preserves the warning history');
console.log('brief offline, refresh-failure and refused-session warnings remain distinguishable after recovery and sign-out');

// Diagnostics keep their own bound: a flood of them pushes out no session event
const kept = sessionEvents(await log());
for (let i = 0; i < 150; i++) {
  await answer('logVehicleState', ['status', 'live', 'visible', true, 'Couldn’t refresh', false, false, true, 200, 503, true, now, now + 4000 + i], store, storage, null);
}
l = await log();
assert.deepEqual(sessionEvents(l), kept, 'a diagnostic pushed out a session event');
assert.deepEqual([l.events.filter(e => e.kind === 'vehicle state').length, l.events[0].at - now], [100, 4149], 'the log keeps the newest 100 diagnostics');
console.log('the log keeps the newest 100 diagnostics apart from the session events');

const originalTimeout = globalThis.setTimeout;
const waits: number[] = [];
let release: (() => void) | undefined;
globalThis.setTimeout = ((callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
  waits.push(ms);
  release = callback;
  return 0 as unknown as ReturnType<typeof setTimeout>;
}) as typeof setTimeout;
try {
  await answer('foregroundGrace', ['visible'], store, storage, null);
  await answer('foregroundGrace', ['hidden'], store, storage, null);
  assert.deepEqual(waits, [], 'Cold launch and backgrounding add no delay');
  const resumed = answer('foregroundGrace', ['visible'], store, storage, null);
  assert.deepEqual(waits, [1000], 'Returning to the foreground starts the connectivity grace');
  assert(release);
  release();
  await resumed;
} finally {
  globalThis.setTimeout = originalTimeout;
}
console.log('connectivity grace waits on a background return without adding a cold-launch delay');

let clockRead = 0;
let failObserve = false;
let hasClock = true;
let missedClock = -1;
const observedModule: NativeModule = {
  available: true,
  call(): Record<string, unknown> {
    if (!hasClock) {
      throw new Error('Clock unavailable');
    }
    const read = clockRead++;
    if (read === missedClock) {
      throw new Error('Clock sample unavailable');
    }
    return { ms: [0, 100, 130][read], epoch: now + 4000 };
  },
  async later(): Promise<Record<string, unknown>> {
    if (failObserve) {
      throw new Error('Observe unavailable');
    }
    return { session: 'diagnostic', observeMs: 8, metrics: [{ session: 'diagnostic', time: 1793800000, category: 'navigation', name: 'tti', value: 0.1, route: '/settings', params: {} }] };
  },
  watch(): void {},
};
assert.equal((await answer('observed', [200, 0, 1], store, storage, observedModule)).ok, true);
l = await logged(200, 'performance data');
assert.equal(l.events[0].at, now + 4000);
assert.equal(l.events[0].detail, 'ready; total=130 ms; Observe=100 ms; processing=30 ms; native Observe=8 ms; rows=1');
failObserve = true;
clockRead = 0;
assert.equal((await answer('observed', [200, 0, 2], store, storage, observedModule)).ok, false);
l = await logged(200, 'performance data', 'failed; total=100 ms; Observe=100 ms; processing=unavailable; rows=0');
assert.equal(l.events[0].detail, 'failed; total=100 ms; Observe=100 ms; processing=unavailable; rows=0');
failObserve = false;
clockRead = 0;
missedClock = 1;
assert.equal((await answer('observed', [200, 0, 3], store, storage, observedModule)).ok, true);
l = await logged(200, 'performance data', 'ready; total=130 ms; Observe=unavailable; processing=unavailable; native Observe=8 ms; clock errors=Clock sample unavailable; rows=1');
assert(!l.events[0].detail.includes('Observe=130 ms'), 'A missing native-answer boundary cannot inflate the Observe duration');
missedClock = -1;
hasClock = false;
failObserve = false;
assert.equal((await answer('observed', [200, 0, 3], store, storage, observedModule)).ok, true, 'A diagnostic clock failure preserves the metrics answer');
const cleared = await answer('clearObserved', [], store, storage, observedModule);
assert.equal(cleared.ok, true);
assert.equal((await answer('observed', [200, cleared.clearedAt, 4], store, storage, observedModule)).metrics.length, 0, 'Clear returns the persisted cutoff for the next metrics read');
console.log('Performance records Observe and processing durations, including failures; unavailable diagnostics preserve the answer');

clearTimeout(timeout);
database.close();
