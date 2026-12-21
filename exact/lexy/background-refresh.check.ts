// bun exact/lexy/background-refresh.check.ts
// Periodic background refresh reads Lexus server caches without waking the car.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lexusRealm, memoryStorage, memoryStore, signIn } from './check-support';

const seen: { method: string; path: string }[] = [];
let statusCode = 200;
let fuel = 74;
let range = 258;
let odometer = 12610;
let tirePsi = 35;
let climateTemp = 70;

const realm = lexusRealm(async (url, init): Promise<Response> => {
  const path = new URL(url).pathname;
  const method = (init?.method ?? 'GET').toUpperCase();
  seen.push({ method, path });
  if (path.endsWith('/vehicle/guid')) {
    return new Response(JSON.stringify({
      payload: [{
        vin: 'VIN1',
        nickName: 'My Lexus',
        extendedCapabilities: { remoteEngineStartStop: true },
      }],
    }), { status: 200 });
  }
  if (statusCode !== 200) {
    return new Response(JSON.stringify({ message: 'Service Unavailable' }), { status: statusCode });
  }
  if (path.endsWith('/route/status')) {
    return new Response(JSON.stringify({
      payload: {
        status: {
          occurrenceDate: '2026-10-02T12:00:00Z',
          vehicleStatus: [],
          latitude: 37.33,
          longitude: -122.03,
          telemetry: { fugage: { value: fuel }, rage: { value: range }, odo: { value: odometer } },
        },
      },
    }), { status: 200 });
  }
  if (path.endsWith('/tires/pressure')) {
    return new Response(JSON.stringify({
      payload: {
        tirePressureStatus: 'NORMAL',
        flTirePressure: { value: tirePsi, unit: 'psi' },
        frTirePressure: { value: tirePsi, unit: 'psi' },
        rlTirePressure: { value: tirePsi, unit: 'psi' },
        rrTirePressure: { value: tirePsi, unit: 'psi' },
      },
    }), { status: 200 });
  }
  if (path.endsWith('/route/climate-settings')) {
    return new Response(JSON.stringify({
      payload: { settingsOn: true, temperature: climateTemp, temperatureUnit: 'F', minTemp: 60, maxTemp: 85, tempInterval: 1, acOperations: [] },
    }), { status: 200 });
  }
  if (path.endsWith('/route/engine-status')) {
    return new Response(JSON.stringify({
      payload: { status: '0', date: '2026-10-02T11:55:00Z', timer: 0 },
    }), { status: 200 });
  }
  return new Response(JSON.stringify({}), { status: 200 });
});
globalThis.fetch = realm.fetch as typeof fetch;

const { answer } = await import('./check-sources');
const { storage } = memoryStorage();

// 1. Signed-out session makes zero network requests
const emptyStore = memoryStore();
const skippedOut = await answer('backgroundRefresh', [], emptyStore, storage, null);
assert.equal(skippedOut, true);
assert.equal(seen.length, 0, 'signed-out background refresh must not call Lexus');

// 2. Demo session makes zero network requests
const demoStore = memoryStore();
demoStore.set('lexy.demo', '1');
const skippedDemo = await answer('backgroundRefresh', [], demoStore, storage, null);
assert.equal(skippedDemo, true);
assert.equal(seen.length, 0, 'demo background refresh must not call Lexus');

// 3. Signed-in session refreshes server-cached telemetry and never wakes the car
const store = memoryStore();
await signIn(answer, store, storage);
const g = await answer('garage', [true, 0, 1_790_900_000_000], store, storage, null);
assert.equal(g.ok, true);
seen.length = 0;

const refreshed = await answer('backgroundRefresh', [], store, storage, null);
assert.equal(refreshed, true);
assert.equal(seen.some(r => r.path.includes('refresh-status')), false, 'background refresh must never wake the car');
assert.equal(seen.every(r => r.method === 'GET'), true, 'background refresh must only issue GET reads');
assert.equal(seen.some(r => r.path.endsWith('/route/status')), true);
assert.equal(seen.some(r => r.path.endsWith('/tires/pressure')), true);
assert.equal(seen.some(r => r.path.endsWith('/route/climate-settings')), true);
assert.equal(seen.some(r => r.path.endsWith('/route/engine-status')), true);

const saved = await answer('savedVehicle', [], store, storage, null);
assert.equal(saved.status.ok, true);
assert.equal(saved.status.fuel, 74);
assert.equal(saved.status.range, 258);
assert.equal(saved.tires.ok, true);
assert.equal(saved.tires.tires[0]?.value, 35);
assert.equal(saved.climate.ok, true);
assert.equal(saved.climate.temperature, 70);
assert.equal(saved.engine.ok, true);

const log = await answer('sessionLog', [20], store, storage, null);
const records = JSON.parse(log.records) as { kind: string; detail: string }[];
assert.equal(records.some(r => r.kind === 'background refresh' && r.detail.startsWith('updated:')), true);

// 4. Server failure preserves saved readings and reports failure cleanly
seen.length = 0;
statusCode = 503;
const failed = await answer('backgroundRefresh', [], store, storage, null);
assert.equal(failed, false);
assert.equal(seen.some(r => r.path.includes('refresh-status')), false);
const kept = await answer('savedVehicle', [], store, storage, null);
assert.equal(kept.status.fuel, 74, 'failed background refresh must preserve saved telemetry');

// 5. Contract and iOS host wake/visibility policy: no automatic launch/resume wakes,
// foreground resume waits for bgSaved, and background-created scenes report hidden.
const appContract = readFileSync(resolve(import.meta.dirname, 'app.contract'), 'utf8');
const primeLines = appContract
  .split('\n')
  .map((line, index) => ({ line: line.trim(), number: index + 1 }))
  .filter(({ line }) => /\bprime\(/.test(line));
assert.equal(
  primeLines.length,
  3,
  `Expected exactly 3 prime() sites (sign-in, lock reconciliation, pull-to-refresh); got ${JSON.stringify(primeLines)}`,
);
assert.equal(appContract.includes('primeLaunch'), false, 'cold launch must never auto-wake the car');
assert.equal(appContract.includes('primeResume'), false, 'foreground resume must never auto-wake the car');
const resumeTask = appContract.split('\n').find(line => line.includes('task resumeRefresh when '));
assert(resumeTask && resumeTask.includes('!pending(bgSaved)'), 'resumeRefresh must wait for bgSaved to settle');
const resumesLine = appContract.split('\n').find(line => line.includes('let resumes = '));
assert(resumesLine && resumesLine.includes('!pending(bgSaved)'), 'tick resumes check must wait for bgSaved to settle');
const pullBlock = appContract.slice(appContract.indexOf('action pullRefresh:'), appContract.indexOf('action afterPrime:'));
assert(pullBlock.includes('!pending(primed)'), 'pullRefresh must not stack concurrent prime requests');

const lexySwift = readFileSync(resolve(import.meta.dirname, 'modules/apple/Lexy.swift'), 'utf8');
assert(
  lexySwift.includes('"lexy-page": ExactNativeFactory(for: LexyModule.self, firstFrame: true)'),
  'lexy-page must mount on the first frame so background scene launches report hidden immediately',
);
assert(
  lexySwift.includes('UIApplication.shared.applicationState == .background') && lexySwift.includes('events.message("hidden")'),
  'PageEvents must emit hidden when UIKit creates a scene in the background',
);

console.log('PASS background-refresh: signed-out/demo skip, server-cache GETs only (zero car wakes), SQLite persistence, failure retention, and Contract/iOS wake-policy invariants');
