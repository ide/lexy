// What the device keeps: the saved vehicle that a launch starts from, doors folded over earlier snapshots, and the files of
// builds before the database
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Result, SQLCommand } from '../../lexy/app.contract.d.ts';
import { withDatabase } from '../../lexy/database';
import { turn } from '../../lexy/turn';
import type { Json } from '../../lexy/wire';
import { Phone, reply, telemetry, type Car } from './support';

const saved = (phone: Phone): Promise<Result<'savedVehicle'>> => phone.ask('savedVehicle');

/** A phone with a car whose readings are all saved */
async function ready(): Promise<{ phone: Phone; car: Car }> {
  const phone = new Phone(), car = await phone.withCar();
  Object.assign(phone.lexus.payloads, {
    pressure: { tirePressureStatus: 'Normal', flTirePressure: { value: 35 } }, 'engine-status': { status: '0' }, 'climate-settings': { settingsOn: true },
    'vehicle-spec': { vehicleSpecifications: { dataItems: [{ dataName: 'Grade', dataValue: 'F SPORT' }] } },
    'vehicle-subscriptions': { paidSubscriptions: [{ productName: 'Remote', status: 'active' }] },
  });
  for (const source of ['status', 'tires', 'engine', 'climate'] as const) {
    assert.equal((await phone.ask(source, car.vin, car, 0, phone.now)).ok, true, source);
  }
  await phone.ask('spec', car.vin, car, phone.now);
  await phone.ask('services', car.vin, car, phone.now);
  return { phone, car };
}

const readings = ['status', 'tires', 'engine', 'climate', 'spec', 'services'] as const;

test('a launch starts from what was saved, in one query and without a request', async () => {
  const { phone, car } = await ready();
  phone.relaunch();
  await phone.ask('session', phone.now);
  phone.sent.length = phone.queries.length = 0;
  const vehicle = await saved(phone);
  assert.deepEqual([vehicle.garage, readings.filter(kind => !vehicle[kind].ok)], [{ ok: true, status: 200, error: '', car, carCount: 1, askedMs: 0 }, []]);
  assert.deepEqual([phone.sent, phone.queries.length], [[], 1]);
});

test('without anything saved, every answer is blank', async () => {
  const leaves = (value: unknown): unknown[] => (value && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [value]);
  // But for the units that a card starts from, and the brand of a car that names none
  assert.deepEqual([...new Set(leaves(await saved(new Phone())))].sort(), ['', 0, 1, 'F', 'L', false].sort());
});

test('the database does one thing after another, and a failure stops only itself', async () => {
  const phone = new Phone(), done: string[] = [], pass = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  await phone.ask('session', phone.now);
  turn.databaseReady = true;
  const slow = withDatabase(async () => {
    await pass();
    done.push('slow');
  });
  const broken = withDatabase(async () => { throw new Error('broken'); }), last = withDatabase(async () => { done.push('last'); });
  await assert.rejects(broken, /broken/);
  await Promise.all([slow, last]);
  assert.deepEqual(done, ['slow', 'last']);
});

test('the saved vehicle is the account\'s first, with its own readings', async () => {
  const { phone, car } = await ready(), before = await saved(phone);
  const insert = phone.database.prepare('INSERT INTO cars VALUES (?, ?, ?, ?)');
  insert.run('guid-1', 'VIN2', 1, JSON.stringify({ ...car, vin: 'VIN2' }));
  insert.run('another account', 'VIN2', -1, JSON.stringify({ ...car, vin: 'VIN2' }));
  phone.database.exec('DELETE FROM readings WHERE kind = \'engine\'');
  phone.database.prepare('INSERT INTO readings VALUES (\'VIN2\', \'engine\', ?)').run(JSON.stringify({ ok: true, status: '1' }));
  const { garage, status, engine } = await saved(phone);
  assert.deepEqual([garage.car.vin, garage.carCount, status, engine.ok], [car.vin, 2, before.status, false]);
  phone.keychain.clear();
  const signedOut = await saved(phone);
  assert.deepEqual([signedOut.garage.car.vin, signedOut.status.ok], ['', false]);
});

test('a row that this build cannot use counts as none, and only that row', async () => {
  const { phone } = await ready(), whole = await saved(phone);
  const change = async (kind: string, row: unknown): Promise<Result<'savedVehicle'>> => {
    const [[before]] = phone.rows('SELECT answer FROM readings WHERE kind = ?', kind);
    const put = phone.database.prepare('UPDATE readings SET answer = ? WHERE kind = ?');
    put.run(typeof row === 'string' ? row : JSON.stringify({ ...JSON.parse(String(before)), ...row as Json }), kind);
    try {
      return await saved(phone);
    } finally {
      put.run(before, kind);
    }
  };
  for (const kind of readings) {
    for (const row of ['{', '[]', { cacheVersion: 2 }, { ok: false }]) {
      const vehicle = await change(kind, row);
      assert.deepEqual(readings.filter(other => !vehicle[other].ok), [kind], JSON.stringify(row));
    }
    // Rows that early builds kept have no version
    assert.deepEqual((await change(kind, { cacheVersion: undefined }))[kind], whole[kind]);
  }
  for (const [kind, row] of [
    // A missing reading never shows as a zero
    ['status', { fuel: null }], ['status', { odometer: undefined }], ['status', { occurredMs: 0 }], ['status', { fetchedMs: 0 }],
    ['tires', { tires: [] }], ['tires', { tires: [{ position: '', value: 5 }, { position: 'a', value: '5' }] }], ['engine', { status: '' }], ['climate', { raw: '{}' }],
    ['spec', { items: undefined }], ['services', { items: {} }],
  ] as const) {
    assert.equal((await change(kind, row))[kind].ok, false, `${kind} ${JSON.stringify(row)}`);
  }
  // What else is missing has a value that says so
  const { status } = await change('status', {
    sections: [{ category: 'Other' }, { section: 'Hood', values: ['Open'] }, { category: 'Other', section: 'Hood', values: ['Closed'] }],
    closuresStaleMs: undefined, latitude: undefined, askedMs: undefined,
  });
  assert.deepEqual([status.ok, status.sections, status.closuresStaleMs, status.latitude, status.askedMs], [true, [{ category: 'Other', section: 'Hood', values: ['Closed'], at: 0 }], 0, 0, 0]);
  assert.equal((await change('engine', { fetchedMs: undefined })).engine.fetchedMs, 0);
});

test('a car that cannot be read takes its readings along', async () => {
  const { phone, car } = await ready(), put = phone.database.prepare('UPDATE cars SET car = ?');
  for (const row of ['{', JSON.stringify({ ...car, cacheVersion: 2 }), JSON.stringify({ ...car, vin: 'VIN2' })]) {
    put.run(row);
    const { garage, status } = await saved(phone);
    assert.deepEqual([garage.ok, garage.car.vin, status.ok], [false, '', false], row);
  }
  put.run(JSON.stringify({ vin: car.vin, nickName: 'My Lexus' }));
  const { garage } = await saved(phone);
  assert.deepEqual([garage.car.nickName, garage.car.capabilities, garage.car.brand], ['My Lexus', [], 'L']);
});

test('a full disk costs a later launch its data, and this one nothing', async () => {
  const phone = new Phone();
  phone.isFull = () => true;
  const car = await phone.withCar();
  assert.equal(car.vin, 'VIN1');
  assert.equal((await phone.ask('status', car.vin, car, 0, phone.now)).fuel, 62);
  assert.equal((await saved(phone)).garage.ok, false);
  phone.isFull = () => false;
  await phone.ask('garage', true, 1, phone.now);
  assert.equal((await saved(phone)).garage.car.vin, 'VIN1', 'the tables are made as soon as there is room');
});

test('a database that fails altogether still lets a person see and use their car', async () => {
  const phone = new Phone();
  phone.isBroken = true;
  assert.equal((await phone.ask('session', phone.now)).signedIn, false);
  const car = await phone.withCar();
  assert.equal(car.vin, 'VIN1');
  assert.deepEqual([(await phone.ask('status', car.vin, car, 0, phone.now)).fuel, (await saved(phone)).garage.ok], [62, false]);
  assert.equal((await phone.ask('command', car, 'door-lock', phone.now)).ok, true);
  phone.lexus.instead = () => reply(503, '');
  assert.deepEqual([(await phone.ask('status', car.vin, car, 1, phone.now)).status, (await phone.ask('garage', true, 1, phone.now)).car.vin], [503, '']);
  assert.equal((await phone.ask('diagnosticPreview', 'car-data', 'status', '', true, '', '', phone.now, 0)).ok, true);
  assert.deepEqual([(await phone.ask('mapsApp', 0)).provider, (await phone.ask('developerMode')).on], ['', false]);
  assert.equal((await phone.ask('signOut', phone.now)).ok, true);
  assert.equal(phone.keychain.size, 0);
});

// --- Doors, windows and openings

type Sections = Record<string, Record<string, string[]>>;

function report(phone: Phone, occurrenceDate: string, closures: Sections): void {
  phone.lexus.payloads.status = { status: { occurrenceDate, telemetry: telemetry(62), vehicleStatus: Object.entries(closures).map(([category, sections]) => ({
    category, sections: Object.entries(sections).map(([section, values]) => ({ section, values: values.map(value => ({ value })) })),
  })) } };
}

const words = ({ sections }: Result<'status'>): string[] => sections.map(({ category, section, values }) => `${category}/${section}: ${values.join(' ')}`);

test('a sparse snapshot folds over what earlier ones said of each door', async () => {
  const phone = new Phone(), car = await phone.withCar();
  const read = (vin = car.vin): Promise<Result<'status'>> => phone.ask('status', vin, { ...car, vin }, 0, phone.now);
  const writes: SQLCommand[][] = [];
  phone.isFull = commands => {
    writes.push(commands);
    return false;
  };
  const noon = '2026-10-01T12:00:00Z', ten = '2026-10-01T10:00:00Z';
  report(phone, ten, { 'Driver Side': { Door: ['Closed', 'Locked'], Window: ['Closed'] }, Other: { Trunk: ['Closed', 'Locked'] }, 'Trip Details': { 'Trip A': ['Open'] } });
  const first = await read();
  assert.deepEqual([words(first), first.closuresStaleMs], [['Driver Side/Door: Closed Locked', 'Driver Side/Window: Closed', 'Other/Trunk: Closed Locked', 'Trip Details/Trip A: Open'], 0]);

  // Right after a drive, a snapshot may hold only a door's lock
  report(phone, noon, { 'Driver Side': { Door: ['Unlocked'] }, Other: { Hood: ['Closed'] } });
  const folded = ['Driver Side/Door: Closed Unlocked', 'Driver Side/Window: Closed', 'Other/Trunk: Closed Locked', 'Other/Hood: Closed'];
  const sparse = await read();
  assert.deepEqual([words(sparse), sparse.closuresStaleMs], [folded, Date.parse(ten)], 'the oldest reading shown dates the last full check');

  // The fold is saved with its snapshot, or neither is
  const save = writes.findLast(commands => commands.some(({ sql }) => sql.includes('INTO readings')))!;
  assert.equal(save.filter(({ sql }) => sql.includes('INTO closures')).length, 4);

  report(phone, '2026-10-01T09:00:00Z', { 'Driver Side': { Window: ['Open'] } });
  assert.deepEqual(words(await read()), folded, 'an older snapshot replaced a newer reading');
  report(phone, noon, { 'Driver Side': { Window: ['Open'], Door: ['Locked'] } });
  assert.deepEqual(words(await read()).slice(0, 2), ['Driver Side/Door: Closed Locked', 'Driver Side/Window: Open'], 'the same time counts as newer');
  // An early build kept no times, which say nothing of the last full check
  phone.database.prepare("INSERT INTO closures VALUES ('VIN1', 'Other', 'Moonroof', 9, 'Closed', 0, NULL, NULL)").run();
  assert.equal((await read()).closuresStaleMs, Date.parse(ten));

  // A door may be heard of by its lock alone
  report(phone, noon, { Other: { 'Glove box': ['Locked'] } });
  assert.equal(words(await read()).at(-1), 'Other/Glove box: Locked');
  report(phone, noon, {});
  assert.equal(words(await read()).at(-1), 'Other/Glove box: Locked');

  report(phone, noon, { Other: { 'Hood’s': ['Closed'] } });
  assert.deepEqual(words(await read('VIN2')), ['Other/Hood’s: Closed'], 'another car starts afresh');
  phone.isFull = () => true;
  assert.deepEqual(words(await read('VIN3')), ['Other/Hood’s: Closed'], 'a database that fails does not fail the read');
});

// --- Before the database

test('the files of early builds move into the database, and one that cannot be read stays', async () => {
  const phone = new Phone(), status = { ...(await (async () => (await ready()).phone.ask('savedVehicle'))()).status };
  const files: Record<string, unknown> = {
    'garage.json': { vin: 'guid-1', answer: { cars: [{ vin: 'VIN1', nickName: 'Early' }, { nickName: 'no VIN' }] } },
    'status.json': { vin: 'VIN1', answer: status }, 'tires.json': '{', 'engine.json': { vin: '', answer: { ok: true } }, 'spec.json': new Uint8Array([0xff]),
    'closures.json': { vin: 'VIN1', rows: {
      hood: { category: 'Other', section: 'Hood', order: 3, position: { value: 'Closed', at: 5 } },
      door: { category: 'Driver Side', section: 'Door', lock: { value: 'Locked', at: 6 } },
    } },
    'maps.json': 'waze', 'observe-cleared.json': '7', 'unrelated.json': {},
  };
  for (const [name, value] of Object.entries(files)) {
    phone.files.set(name, typeof value === 'string' || value instanceof Uint8Array ? value : JSON.stringify(value));
  }
  await phone.signIn();
  const vehicle = await saved(phone);
  assert.deepEqual([vehicle.garage.car.nickName, vehicle.garage.carCount, vehicle.status], ['Early', 1, status]);
  assert.deepEqual(phone.rows('SELECT section, ord, position, position_at, lock, lock_at FROM closures ORDER BY ord'), [['Door', 1, null, null, 'Locked', 6], ['Hood', 3, 'Closed', 5, null, null]]);
  assert.deepEqual([(await phone.ask('mapsApp', 0)).provider, (await phone.ask('developerMode')).clearedAt], ['waze', 7]);
  assert.deepEqual([...phone.files.keys()].sort(), ['engine.json', 'spec.json', 'tires.json', 'unrelated.json']);
  for (const [kind, answer] of Object.entries(await saved((await ready()).phone))) {
    if (kind !== 'garage') {
      const early = new Phone();
      early.files.set('garage.json', String(files['garage.json'] && JSON.stringify(files['garage.json'])));
      early.files.set(`${kind}.json`, JSON.stringify({ vin: 'VIN1', answer }));
      await early.signIn();
      assert.deepEqual((await saved(early))[kind as 'status'], answer, kind);
    }
  }
  // They are looked for once
  phone.files.set('maps.json', 'google');
  phone.relaunch();
  assert.equal((await phone.ask('mapsApp', 0)).provider, 'waze');
});

test('files that cannot be listed or removed cost nothing but themselves', async () => {
  const phone = new Phone();
  phone.files.set('maps.json', 'waze');
  phone.files.delete = () => { throw new Error('Read-only'); };
  assert.equal((await phone.ask('mapsApp', 0)).provider, 'waze');
  const other = new Phone();
  other.files.keys = () => { throw new Error('No such folder'); };
  assert.equal((await other.ask('mapsApp', 0)).provider, '');
});
