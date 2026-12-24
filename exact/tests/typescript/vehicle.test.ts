// The car: what each read makes of Lexus's reply, what each write sends, and which requests go out together
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Source } from '../../lexy/app.contract.d.ts';
import type { Json } from '../../lexy/wire';
import { Phone, print, PROFILE, reply, telemetry, type Car } from './support';

const climateSettings = {
  settingsOn: true, temperature: 72, temperatureUnit: 'F', minTemp: 60, maxTemp: 85, tempInterval: 1, kept: 'as it was',
  acOperations: [{
    categoryName: 'defrost', available: true,
    acParameters: [{ name: 'frontDefrost', available: true, enabled: false }, { name: 'rearDefrost', available: true, enabled: true }, { name: 'other', enabled: false }],
  }, { categoryName: 'seats' }],
};
const pressures = (front: unknown): Json => ({
  tirePressureStatus: 'Normal', flTirePressure: { value: front, unit: 'psi', displayLowTirePressureWarning: true },
  frTirePressure: { value: 37 }, rlTirePressure: { value: 38 }, rrTirePressure: { value: '36' },
});

async function ready(profile: Json = {}): Promise<{ phone: Phone; car: Car }> {
  const phone = new Phone();
  return { phone, car: await phone.withCar(profile) };
}

const paths = (phone: Phone): string[] => phone.sent.map(({ path }) => path.slice(path.lastIndexOf('/') + 1));

// --- Reads

test('the garage answers with the first car and what it can do', async () => {
  const { phone, car } = await ready({
    brand: undefined, displayModelDescription: '2026 Lexus IS 350',
    extendedCapabilities: { hornCapable: true, doorLockUnlockCapable: true, buzzerCapable: false, newCapable: true },
  });
  assert.deepEqual([car.brand, car.description, car.capabilities], ['L', '2026 Lexus IS 350', ['doorLockUnlockCapable', 'hornCapable']]);
  const all = [
    'doorLockUnlockCapable', 'remoteEngineStartStop', 'trunkLockUnlockCapable', 'lightsCapable', 'hazardCapable', 'hornCapable', 'buzzerCapable', 'moonroofCloseCapable',
    'powerWindowsCloseCapable', 'powerWindowsOpenCapable',
  ];
  phone.lexus.garage = [{ ...PROFILE, extendedCapabilities: Object.fromEntries(all.map(name => [name, true])) }];
  assert.deepEqual((await phone.ask('garage', true, 1, phone.now)).car.capabilities, all);
  phone.lexus.garage = [];
  const empty = await phone.ask('garage', true, 1, phone.now);
  assert.deepEqual([empty.ok, empty.car.vin, empty.carCount], [true, '', 0], 'an account without a car is no failure');
  assert.equal((await phone.ask('savedVehicle')).garage.car.vin, '');
});

test('a garage without cars in it keeps the last one, and says when it was asked', async () => {
  const { phone, car } = await ready();
  for (const body of [{ message: 'Temporarily unavailable' }, { payload: {} }, { payload: [{}] }, { payload: [PROFILE, { vin: '' }] }]) {
    phone.lexus.instead = () => reply(200, body);
    const kept = await phone.ask('garage', true, 1, phone.now + 5);
    assert.deepEqual(kept, { ok: false, status: 200, error: 'Lexus returned an incomplete vehicle list. Try again.', car, carCount: 1, askedMs: phone.now + 5 }, JSON.stringify(body));
  }
  phone.database.exec('DELETE FROM cars');
  const none = await phone.ask('garage', true, 2, phone.now);
  assert.deepEqual([none.ok, none.car.vin, none.carCount], [false, '', 0]);
});

test('a request looks like the Lexus app\'s, whatever it asks for', async () => {
  const { phone, car } = await ready();
  await phone.ask('garage', true, 1, phone.now);
  await phone.ask('status', car.vin, car, 0, phone.now);
  await phone.ask('services', car.vin, car, phone.now);
  await phone.ask('rename', car, 'Road Trip', phone.now);
  const [garage, status, services, rename] = phone.sent.map(({ headers: { Authorization, 'X-CORRELATIONID': id, 'X-API-KEY': key, ...headers } }) => {
    assert.deepEqual([Authorization, /^[0-9a-f-]{36}$/.test(id), print(key)], ['Bearer access-1', true, '0ef0a1']);
    return headers;
  });
  const every = {
    Accept: 'application/json', 'Content-Type': 'application/json', 'X-APPBRAND': 'L', 'X-CHANNEL': 'ONEAPP', 'X-LOCALE': 'en-US', 'X-OSNAME': 'iOS', 'X-OSVERSION': '18.5',
    'X-APPVERSION': '3.4.0', 'X-DEVICE-TIMEZONE': 'PST', 'X-GUID': 'guid-1',
  };
  assert.deepEqual([garage, status, services, rename], [
    every, { ...every, VIN: 'VIN1', 'X-BRAND': 'L', 'X-GENERATION': '', brand: 'L', generation: '' },
    { ...every, VIN: 'VIN1', 'X-BRAND': 'L', GENERATION: '', REGION: 'US', 'ASI-CODE': 'A', 'HW-TYPE': 'H', DATETIME: `${phone.now}`, entryPoint: 'SUBSCRIPTIONS' },
    { ...every, 'X-BRAND': 'L', DATETIME: `${phone.now}` },
  ]);
});

test('a status snapshot is read whole', async () => {
  const { phone, car } = await ready();
  phone.lexus.payloads.status = { status: {
    occurrenceDate: '2026-10-01T10:00:00Z', cautionOverallCount: 2, latitude: 37.33, longitude: '-122.01',
    telemetry: { fugage: { value: 62, unit: '%' }, rage: { value: '214', unit: 'Mile' }, odo: { value: 12482, unit: 'Mile' } },
    vehicleStatus: [
      { category: 'Driver Side', sections: [{ section: 'Door', values: [{ value: 'Closed' }, { value: 'Locked' }] }] },
      { category: 'Trip Details', sections: [{ section: 'Trip A', values: [{ value: '272.1 miles' }] }, { section: 'Trip B', values: [{ value: 735.1 }] }] },
    ],
  } };
  const occurredMs = Date.parse('2026-10-01T10:00:00Z');
  // Contract's clock stops while the phone sleeps, so the time that it asks with may have passed
  const status = await phone.ask('status', car.vin, car, 0, phone.now - 5000);
  assert.deepEqual(status, {
    ok: true, status: 200, error: '', occurredMs, fetchedMs: phone.now, askedMs: phone.now, fuel: 62, range: 214, rangeUnit: 'Mile', odometer: 12482, odometerUnit: 'Mile',
    caution: 2, latitude: 37.33, longitude: -122.01, tripA: 272.1, tripB: 735.1, closuresStaleMs: 0,
    sections: [
      { category: 'Driver Side', section: 'Door', values: ['Closed', 'Locked'], at: occurredMs },
      { category: 'Trip Details', section: 'Trip A', values: ['272.1 miles'], at: occurredMs }, { category: 'Trip Details', section: 'Trip B', values: ['735.1'], at: occurredMs },
    ],
  });
  assert.deepEqual((await phone.ask('savedVehicle')).status, status);
});

test('a snapshot without a reading keeps the last status with its age', async () => {
  const { phone, car } = await ready();
  const whole = phone.lexus.payloads.status as { status: Json };
  const first = await phone.ask('status', car.vin, car, 0, phone.now);
  phone.now += 60_000;
  for (const [status, words] of [
    [{}, /incomplete status snapshot/], [{ ...whole.status, occurrenceDate: '' }, /incomplete/], [{ ...whole.status, vehicleStatus: undefined }, /incomplete/],
    [{ ...whole.status, telemetry: telemetry(null) }, /incomplete/], [{ ...whole.status, telemetry: telemetry('') }, /incomplete/],
  ] as const) {
    phone.lexus.payloads.status = { status };
    const kept = await phone.ask('status', car.vin, car, 1, phone.now);
    assert.match(kept.error, words, JSON.stringify(status));
    assert.deepEqual(kept, { ...first, error: kept.error, askedMs: phone.now });
  }
  // The first read of another car has nothing to fall back on
  phone.lexus.instead = () => reply(400, {});
  const refused = await phone.ask('status', 'VIN2', { ...car, vin: 'VIN2' }, 0, phone.now);
  assert.deepEqual([refused.ok, refused.status, refused.error, refused.fuel, refused.fetchedMs], [false, 400, '', 0, phone.now]);
});

test('a source that gets an incomplete reply answers with its last good one, for each car apart', async () => {
  const { phone, car } = await ready(), other = { ...car, vin: 'VIN2' };
  const { payloads } = phone.lexus;
  const read = (source: 'tires' | 'engine' | 'climate', of = car): Promise<unknown> => phone.ask(source, of.vin, of, 1, phone.now);
  for (const [source, part, good, late, incomplete] of [
    ['tires', 'pressure', pressures(35), pressures(31), [{}, { tirePressureStatus: 'Normal' }, { ...pressures(30), tirePressureStatus: '' }]],
    // An unknown status must not make a running engine a stopped one
    ['engine', 'engine-status', { status: '1', timer: 20, date: '2026-10-01T10:00:00Z' }, { status: '2' }, [{}, { status: '' }, { status: '3' }, { status: 'unavailable' }]],
    ['climate', 'climate-settings', climateSettings, { settingsOn: false }, [{}, { settingsOn: 'on' }, { ...climateSettings, temperature: undefined }, { ...climateSettings, temperature: 'warm' }]],
  ] as const) {
    payloads[part] = good;
    const first = await read(source);
    payloads[part] = late;
    const second = await read(source, other);
    assert.notEqual(JSON.stringify(first), JSON.stringify(second));
    for (const payload of incomplete) {
      payloads[part] = payload;
      assert.deepEqual([await read(source), await read(source, other)], [first, second], `${source}: ${JSON.stringify(payload)}`);
    }
    phone.lexus.instead = () => 'no reply';
    assert.deepEqual(await read(source), first);
    phone.lexus.instead = () => undefined;
    assert.deepEqual((await phone.ask('savedVehicle'))[source], first);
  }
});

test('tires, engine and climate say what their screens show', async () => {
  const { phone, car } = await ready();
  phone.lexus.payloads.pressure = pressures(31);
  assert.deepEqual(await phone.ask('tires', car.vin, car, 0, phone.now), {
    ok: true, status: 'Normal', unit: 'psi', tires: [
      { position: 'flTirePressure', value: 31, low: true }, { position: 'frTirePressure', value: 37, low: false },
      { position: 'rlTirePressure', value: 38, low: false }, { position: 'rrTirePressure', value: 36, low: false },
    ],
  });
  phone.lexus.payloads['engine-status'] = { status: '1', timer: '20', date: '2026-10-01T10:00:00Z' };
  assert.deepEqual(await phone.ask('engine', car.vin, car, 0, 0), { ok: true, status: '1', startedMs: Date.parse('2026-10-01T10:00:00Z'), timer: 20, fetchedMs: phone.now });
  phone.lexus.payloads['climate-settings'] = climateSettings;
  const { raw, ...climate } = await phone.ask('climate', car.vin, car, 0, phone.now);
  assert.deepEqual(climate, { ok: true, on: true, temperature: 72, unit: 'F', min: 60, max: 85, step: 1, front: true, frontEnabled: false, rear: true, rearEnabled: true });
  assert.deepEqual(JSON.parse(raw), climateSettings);
  const [defrost] = climateSettings.acOperations;
  phone.lexus.payloads['climate-settings'] = { ...climateSettings, acOperations: [{ ...defrost, available: false }] };
  assert.deepEqual((({ front, rear }) => [front, rear])(await phone.ask('climate', car.vin, car, 0, phone.now)), [false, false], 'a car whose defrost is not available');
  // Some cars have a switch alone
  phone.lexus.payloads['climate-settings'] = undefined;
  phone.lexus.instead = () => reply(200, { settingsOn: false });
  assert.deepEqual((({ on, unit, step, min, max }) => [on, unit, step, min, max])(await phone.ask('climate', car.vin, car, 0, phone.now)), [false, 'F', 1, 0, 0]);
});

test('the specs and services list what Lexus names', async () => {
  const { phone, car } = await ready();
  phone.lexus.payloads['vehicle-spec'] = {
    vehicleSpecifications: { dataItems: [{ dataName: 'Grade', dataValue: 'F SPORT' }] }, additionalDetails: { dataItems: [{ dataName: 'Order Date', dataValue: 3 }] },
  };
  assert.deepEqual(await phone.ask('spec', car.vin, car, phone.now), { ok: true, items: [{ name: 'Grade', value: 'F SPORT' }, { name: 'Order Date', value: '3' }] });
  phone.lexus.payloads['vehicle-subscriptions'] = {
    paidSubscriptions: [{ displayProductName: 'Remote Connect', status: ' ACTIVE ', subscriptionEndDate: '2028-04-01' }, { status: 'ACTIVE' }],
    trialSubscriptions: [{ productName: 'Drive Connect' }], complimentarySubscriptions: [{ productName: 'Service Connect', status: 'active' }],
  };
  const services = await phone.ask('services', car.vin, car, phone.now);
  assert.deepEqual(services, { ok: true, items: [
    { bucket: 'paid', name: 'Remote Connect', status: 'Active', endMs: Date.parse('2028-04-01') }, { bucket: 'trial', name: 'Drive Connect', status: 'Unknown', endMs: 0 },
    { bucket: 'complimentary', name: 'Service Connect', status: 'Active', endMs: 0 },
  ] });
  const { headers } = phone.sent.at(-1)!;
  assert.deepEqual([headers.REGION, headers['ASI-CODE'], headers['HW-TYPE'], headers.DATETIME], ['US', 'A', 'H', `${phone.now}`]);
  // A list without entries is an answer
  phone.lexus.payloads['vehicle-spec'] = {};
  assert.deepEqual(await phone.ask('spec', car.vin, car, phone.now), { ok: true, items: [] });
  assert.deepEqual((await phone.ask('savedVehicle')).services, services);
});

test('nothing is asked before there is a car, or of a car that lacks the feature', async () => {
  const { phone, car } = await ready(), none = { ...car, vin: '' };
  const ask: [Source, ...unknown[]][] = [
    ['status', '', none, 0, phone.now], ['tires', '', none, 0, phone.now], ['climate', '', none, 0, phone.now], ['spec', '', none, phone.now],
    ['engine', car.vin, { ...car, capabilities: [] }, 0, phone.now], ['services', car.vin, { ...car, region: '' }, phone.now], ['services', car.vin, { ...car, hwType: '' }, phone.now],
  ];
  for (const [source, ...args] of ask) {
    const { ok } = await (phone.ask as (source: Source, ...args: unknown[]) => Promise<{ ok: boolean }>).call(phone, source, ...args);
    assert.equal(ok, false, source);
  }
  assert.deepEqual(phone.sent, []);
});

// --- Requests that go out together

test('the reads after discovery go out together, and each then claims its reply', async () => {
  const { phone, car } = await ready();
  for (const source of ['status', 'tires', 'climate', 'engine'] as const) {
    await phone.ask(source, car.vin, car, 0, phone.now);
  }
  await phone.ask('spec', car.vin, car, phone.now);
  await phone.ask('services', car.vin, car, phone.now);
  const [first, ...rest] = phone.sent.map(({ reads }) => reads);
  assert.deepEqual(first!.start.map(({ url }) => url.slice(url.lastIndexOf('/') + 1)).sort(), ['climate-settings', 'engine-status', 'pressure', 'vehicle-spec', 'vehicle-subscriptions']);
  assert(first!.start.every(({ headers }) => headers.VIN === 'VIN1'));
  assert.deepEqual(rest.map(reads => [reads?.group, reads?.start]), rest.map(() => [first!.group, []]));
  // The next refresh is not of that group
  await phone.ask('status', car.vin, car, 1, phone.now);
  assert.equal(phone.sent.at(-1)!.reads, undefined);
  // The same car found again starts no group, and another one does
  await phone.ask('garage', true, 1, phone.now);
  await phone.ask('status', car.vin, car, 2, phone.now);
  assert.equal(phone.sent.at(-1)!.reads, undefined);
  phone.lexus.garage = [{ ...PROFILE, vin: 'VIN2', extendedCapabilities: {}, region: '' }];
  await phone.ask('garage', true, 2, phone.now);
  await phone.ask('status', car.vin, car, 3, phone.now);
  assert.equal(phone.sent.at(-1)!.reads, undefined, 'a read of the first car joined the group of the second');
  await phone.ask('status', 'VIN2', { ...car, vin: 'VIN2' }, 0, phone.now);
  assert.deepEqual(phone.sent.at(-1)!.reads!.start.map(({ url }) => url.slice(url.lastIndexOf('/') + 1)), ['pressure', 'climate-settings', 'vehicle-spec']);
  // So does one that was gone, or that another person signs in to
  const loseCar = async (): Promise<void> => {
    phone.lexus.garage = [];
    await phone.ask('garage', true, 3, phone.now);
  };
  const changeAccount = async (): Promise<void> => {
    await phone.ask('signOut', phone.now);
    await phone.signIn();
  };
  for (const change of [loseCar, changeAccount]) {
    await change();
    phone.lexus.garage = [PROFILE];
    await phone.ask('garage', true, 4, phone.now);
    await phone.ask('status', car.vin, car, 4, phone.now);
    assert.equal(phone.sent.at(-1)!.reads?.start.length, 5);
  }
});

test('a write drops the replies that were asked for before it', async () => {
  const { phone, car } = await ready();
  await phone.ask('status', car.vin, car, 0, phone.now);
  await phone.ask('command', car, 'door-lock', phone.now);
  await phone.ask('tires', car.vin, car, 0, phone.now);
  assert.equal(phone.sent.at(-1)!.reads, undefined);
});

test('asking the car to report wakes it once, and groups the reads that follow', async () => {
  const { phone, car } = await ready();
  for (const [isRefresh, others] of [[true, ['pressure', 'climate-settings', 'engine-status']], [false, ['pressure']]] as const) {
    assert.deepEqual(await phone.ask('prime', car, phone.now, isRefresh), { ok: true, status: 200, error: '', at: phone.now });
    const { method, path, body, headers } = phone.sent.at(-1)!;
    assert.deepEqual([method, path, JSON.parse(body!), headers.VIN], ['POST', '/v1/remote/route/refresh-status', { autoFixPopup: false }, 'VIN1']);
    await phone.ask('status', car.vin, car, 0, phone.now);
    assert.deepEqual(phone.sent.at(-1)!.reads!.start.map(({ url }) => url.slice(url.lastIndexOf('/') + 1)), others);
  }
  phone.lexus.instead = ({ path }) => (path.endsWith('/refresh-status') ? reply(503, { message: 'Busy' }) : undefined);
  assert.deepEqual(await phone.ask('prime', car, phone.now, true), { ok: false, status: 503, error: 'Busy', at: phone.now });
  await phone.ask('status', car.vin, car, 0, phone.now);
  assert.equal(phone.sent.at(-1)!.reads!.start.length, 3, 'the dashboard reads again after a wake-up that failed too');
  // A car without remote start has no engine to ask about
  const plain = { ...car, capabilities: [] };
  await phone.ask('prime', plain, phone.now, true);
  await phone.ask('status', car.vin, plain, 0, phone.now);
  assert.equal(phone.sent.at(-1)!.reads!.start.length, 2);
  // A wake-up before any snapshot is saved groups no reads for the next turn
  const fresh = new Phone();
  await fresh.signIn();
  await fresh.ask('prime', car, fresh.now, true);
  await fresh.ask('status', car.vin, car, 0, fresh.now);
  assert.equal(fresh.sent.at(-1)!.reads, undefined);
});

// --- Writes

test('a command answers with the code that Lexus gave it', async () => {
  const { phone, car } = await ready();
  const result = { command: 'door-lock', at: phone.now };
  for (const [body, returnCode] of [[{ payload: { returnCode: '000000' } }, '000000'], [{ returnCode: 'ONE-RES-10001' }, 'ONE-RES-10001'], [{}, '']] as const) {
    phone.lexus.instead = () => reply(200, body);
    assert.deepEqual(await phone.ask('command', car, 'door-lock', phone.now), { ok: true, status: 200, error: '', ...result, returnCode });
  }
  assert.deepEqual(JSON.parse(phone.sent.at(-1)!.body!), { command: 'door-lock', autoFixPopup: false });
  await phone.ask('command', car, 'buzzer-warning', phone.now);
  assert.equal(JSON.parse(phone.sent.at(-1)!.body!).beepCount, 10);
  phone.lexus.instead = () => reply(503, { message: 'Busy' });
  assert.deepEqual(await phone.ask('command', car, 'door-lock', phone.now), { ok: false, status: 503, error: 'Busy', ...result, returnCode: '' });
  phone.lexus.instead = () => 'no reply';
  assert.equal((await phone.ask('command', car, 'door-lock', phone.now)).status, 0);
});

test('a rename names the account, the car and the time', async () => {
  const { phone, car } = await ready();
  assert.deepEqual(await phone.ask('rename', car, 'Road Trip', phone.now), { ok: true, status: 200, error: '' });
  const { method, body, headers } = phone.sent.at(-1)!;
  assert.deepEqual([method, JSON.parse(body!), headers.DATETIME, headers.VIN], ['PUT', { nickName: 'Road Trip', guid: 'guid-1', vin: 'VIN1' }, `${phone.now}`, undefined]);
  phone.lexus.instead = () => reply(500, { message: 'Try later' });
  assert.deepEqual(await phone.ask('rename', car, 'Road Trip', phone.now), { ok: false, status: 500, error: 'Try later' });
  phone.keychain.clear();
  phone.sent.length = 0;
  assert.match((await phone.ask('rename', car, 'Road Trip', phone.now)).error, /no customer GUID/);
  assert.deepEqual(phone.sent, []);
});

test('a climate change writes every setting back, and is saved once Lexus accepts it', async () => {
  const { phone, car } = await ready();
  phone.lexus.payloads['climate-settings'] = climateSettings;
  const { raw } = await phone.ask('climate', car.vin, car, 0, phone.now);
  const accepted = await phone.ask('setClimate', car, raw, false, 68, true, false, phone.now);
  assert.deepEqual([accepted.ok, accepted.on, accepted.temperature, accepted.frontEnabled, accepted.rearEnabled], [true, false, 68, true, false]);
  const { method, body } = phone.sent.at(-1)!, [defrost, seats] = climateSettings.acOperations;
  const [front, rear, other] = defrost.acParameters!;
  assert.deepEqual([method, JSON.parse(body!)], ['PUT', {
    ...climateSettings, settingsOn: false, temperature: 68,
    acOperations: [{ ...defrost, acParameters: [{ ...front, enabled: true }, { ...rear, enabled: false }, other] }, seats],
  }]);
  assert.deepEqual((await phone.ask('savedVehicle')).climate, accepted);
  phone.lexus.instead = () => reply(503, '');
  assert.equal((await phone.ask('setClimate', car, raw, true, 70, false, false, phone.now)).ok, false);
  assert.deepEqual((await phone.ask('savedVehicle')).climate, accepted, 'a refused change was saved');
  phone.lexus.instead = () => undefined;
  assert.equal((await phone.ask('setClimate', car, '{', true, 70, false, false, phone.now)).ok, false);
  // A car whose settings Lexy cannot read has no card to show the change on
  assert.equal((await phone.ask('setClimate', car, '{"maxTemp": 80}', true, NaN, false, false, phone.now)).ok, false);
});

// --- In the background

test('the background refresh reads what Lexus has and never asks the car', async () => {
  const { phone, car } = await ready();
  Object.assign(phone.lexus.payloads, { pressure: pressures(35), 'climate-settings': climateSettings, 'engine-status': { status: '0' } });
  assert.equal(await phone.ask('backgroundRefresh'), true);
  assert.deepEqual([paths(phone), phone.sent.map(({ method }) => method)], [['status', 'pressure', 'climate-settings', 'engine-status'], ['GET', 'GET', 'GET', 'GET']]);
  assert.equal(phone.sent[0].reads!.start.length, 3);
  const { status, tires, climate, engine } = await phone.ask('savedVehicle');
  assert.deepEqual([status.fuel, tires.tires[0].value, climate.temperature, engine.ok], [62, 35, 72, true]);
  const lines = async (): Promise<string[]> => (await phone.log()).filter(({ kind }) => kind === 'background refresh').map(({ detail }) => detail);
  assert.deepEqual(await lines(), ['updated: status, tires, climate, engine']);
  phone.lexus.instead = () => reply(503, '');
  assert.equal(await phone.ask('backgroundRefresh'), false);
  assert.equal((await lines())[0], 'failed: status HTTP 503, tires, climate, engine');
  assert.equal((await phone.ask('savedVehicle')).status.fuel, 62);
  // A car without a remote start has no engine to read
  phone.lexus.instead = () => undefined;
  phone.database.prepare('UPDATE cars SET car = ?').run(JSON.stringify({ ...car, capabilities: [] }));
  phone.sent.length = 0;
  await phone.ask('backgroundRefresh');
  assert.deepEqual([paths(phone), phone.sent[0].reads!.start.length], [['status', 'pressure', 'climate-settings'], 2]);
  assert.equal((await lines())[0], 'updated: status, tires, climate');
  phone.database.prepare('UPDATE cars SET car = ?').run(JSON.stringify(car));
  phone.database.exec("DELETE FROM readings WHERE kind != 'status'");
  phone.lexus.instead = ({ path }) => (path.endsWith('/status') ? undefined : reply(503, ''));
  assert.equal(await phone.ask('backgroundRefresh'), true);
  assert.equal((await lines())[0], 'updated: status, tires unavailable, climate unavailable, engine unavailable');
});

test('the background refresh leaves the signed-out and the demo alone, and finds a car it does not know', async () => {
  const signedOut = new Phone(), demo = new Phone();
  await demo.ask('useDemo', true);
  await demo.signIn();
  for (const phone of [signedOut, demo]) {
    assert.equal(await phone.ask('backgroundRefresh'), true);
    assert.deepEqual(phone.sent, []);
  }
  const phone = new Phone();
  await phone.signIn();
  phone.sent.length = 0;
  assert.equal(await phone.ask('backgroundRefresh'), true);
  assert.deepEqual(paths(phone).slice(0, 2), ['guid', 'status']);
  await phone.ask('signOut', phone.now);
  await phone.signIn();
  phone.lexus.garage = [];
  assert.equal(await phone.ask('backgroundRefresh'), true);
  assert.deepEqual((({ kind, detail }) => [kind, detail])((await phone.log())[0]), ['background refresh', 'no vehicle on account']);
  phone.lexus.instead = () => 'no reply';
  assert.equal(await phone.ask('backgroundRefresh'), false);
  assert.deepEqual((({ kind, detail }) => [kind, detail])((await phone.log())[0]), ['background refresh', 'garage failed (no HTTP status)']);
});

// --- Developer Tools

test('each data state changes the garage only where the screens look', async () => {
  const { phone } = await ready(), real = await phone.ask('garage', true, 1, phone.now);
  for (const [state, ...shown] of [
    ['live', true, 200, 'VIN1', 1], ['offline-cached', true, 200, 'VIN1', 1], ['loading', true, 200, '', 0], ['offline-empty', true, 200, '', 0],
    ['error-cached', false, 503, 'VIN1', 1], ['error-empty', false, 503, '', 0], ['no-vehicle', true, 200, '', 0],
  ] as const) {
    const { ok, status, error, car, carCount } = await phone.ask('debugGarage', state, real);
    assert.deepEqual([ok, status, car.vin, carCount], shown, state);
    assert.equal(error, ok ? '' : 'Service Unavailable');
  }
});
