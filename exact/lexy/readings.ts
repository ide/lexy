// The account's cars and each car's last good readings, as the database keeps them. A read answers from here when Lexus
// does not, so a screen shows the data it has beside the failure.
import type { Result, SQLCommand, SQLValue } from './app.contract.d.ts';
import { mergeClosures, type HeldClosure, type Section } from './closures';
import { withDatabase } from './database';
import { resetDemo } from './demo';
import { turn } from './turn';
import { hasReading, list, number, parse, record, text, type Json } from './wire';

type Car = Result<'garage'>['car'];
type Climate = Result<'climate'>;
type Engine = Result<'engine'>;
type Status = Result<'status'>;

/** One kind of reading, which has a row for each car */
export interface Reading<T> {
  kind: string;
  /** The answer before there is a reading */
  empty: T;
  /** The answer that a row holds; null when this build cannot use it */
  restore(saved: Json): T | null;
}

export const statusReading: Reading<Status> = {
  kind: 'status',
  empty: {
    ok: false, status: 0, error: '', occurredMs: 0, fetchedMs: 0, fuel: 0, range: 0, rangeUnit: '', odometer: 0, odometerUnit: '',
    caution: 0, latitude: 0, longitude: 0, tripA: 0, tripB: 0, sections: [], closuresStaleMs: 0, askedMs: 0,
  },
  restore: saved => {
    // Never show a missing fuel level, range or odometer reading as a zero
    const readings = [saved.occurredMs, saved.fetchedMs, saved.fuel, saved.range, saved.odometer, saved.tripA, saved.tripB];
    if (!readings.every(Number.isFinite) || number(saved.occurredMs) <= 0 || number(saved.fetchedMs) <= 0) {
      return null;
    }
    return {
      ok: true,
      status: 200,
      error: '',
      occurredMs: number(saved.occurredMs),
      fetchedMs: number(saved.fetchedMs),
      fuel: number(saved.fuel),
      range: number(saved.range),
      rangeUnit: text(saved.rangeUnit),
      odometer: number(saved.odometer),
      odometerUnit: text(saved.odometerUnit),
      caution: number(saved.caution),
      latitude: number(saved.latitude),
      longitude: number(saved.longitude),
      tripA: number(saved.tripA),
      tripB: number(saved.tripB),
      sections: list(saved.sections).map(record).filter(found => text(found.category) && text(found.section) && Array.isArray(found.values))
        .map(found => ({ category: text(found.category), section: text(found.section), values: list(found.values).map(text), at: number(found.at) })),
      closuresStaleMs: number(saved.closuresStaleMs),
      askedMs: number(saved.askedMs),
    };
  },
};

export const tiresReading: Reading<Result<'tires'>> = {
  kind: 'tires',
  empty: { ok: false, status: '', unit: '', tires: [] },
  restore: saved => {
    const tires = list(saved.tires).map(record).filter(tire => text(tire.position) && Number.isFinite(tire.value))
      .map(tire => ({ position: text(tire.position), value: number(tire.value), low: tire.low === true }));
    return tires.length ? { ok: true, status: text(saved.status), unit: text(saved.unit), tires } : null;
  },
};

export const engineReading: Reading<Engine> = {
  kind: 'engine',
  empty: { ok: false, status: '', startedMs: 0, timer: 0, fetchedMs: 0 },
  restore: saved => decodeEngine(saved, number(saved.startedMs), number(saved.fetchedMs)),
};

export const specReading: Reading<Result<'spec'>> = {
  kind: 'spec',
  empty: { ok: false, items: [] },
  restore: ({ items }) => (Array.isArray(items) ? { ok: true, items: items.map(record).map(item => ({ name: text(item.name), value: text(item.value) })) } : null),
};

export const servicesReading: Reading<Result<'services'>> = {
  kind: 'services',
  empty: { ok: false, items: [] },
  restore: ({ items }) => (Array.isArray(items) ? {
    ok: true,
    items: items.map(record).map(item => ({ bucket: text(item.bucket), name: text(item.name), status: text(item.status), endMs: number(item.endMs) })),
  } : null),
};

export const climateReading: Reading<Climate> = {
  kind: 'climate',
  empty: { ok: false, raw: '', on: false, temperature: 0, unit: 'F', min: 0, max: 0, step: 1, front: false, frontEnabled: false, rear: false, rearEnabled: false },
  restore: saved => decodeClimate(record(parse(text(saved.raw)))),
};

/** Lexus also answers "2" for an engine that is not running. Null for anything else, which must not confirm a stop. */
export function decodeEngine(payload: Json, startedMs: number, fetchedMs: number): Engine | null {
  const status = text(payload.status);
  return ['0', '1', '2'].includes(status) ? { ok: true, status, startedMs, timer: number(payload.timer), fetchedMs } : null;
}

/** The settings that a card shows. `raw` holds all of them, which a change writes back whole. */
export function decodeClimate(settings: Json): Climate | null {
  const hasRange = number(settings.maxTemp) > number(settings.minTemp);
  if (typeof settings.settingsOn !== 'boolean' || (hasRange && !hasReading(settings.temperature))) {
    return null;
  }
  const defrost = list(settings.acOperations).map(record).find(found => found.categoryName === 'defrost' && found.available === true);
  const available = list(defrost?.acParameters).map(record).filter(found => found.available === true);
  const front = available.find(found => found.name === 'frontDefrost'), rear = available.find(found => found.name === 'rearDefrost');
  return {
    ok: true,
    raw: JSON.stringify(settings),
    on: settings.settingsOn,
    temperature: number(settings.temperature),
    unit: text(settings.temperatureUnit) || 'F',
    min: number(settings.minTemp),
    max: number(settings.maxTemp),
    step: number(settings.tempInterval) || 1,
    front: !!front,
    frontEnabled: front?.enabled === true,
    rear: !!rear,
    rearEnabled: rear?.enabled === true,
  };
}

export async function storedReading<T>(reading: Reading<T>, vin: string): Promise<T | null> {
  const found = await withDatabase(db => db.query('SELECT answer FROM readings WHERE vin = ? AND kind = ?', [vin, reading.kind])).catch(() => null);
  return restored(reading, found?.rows[0]?.[0]);
}

/** Keeps an answer, with `alongside` in the same transaction, and gives it back. A failed write only costs a later launch. */
export async function saveReading<T extends object>(reading: Reading<T>, vin: string, answer: T, alongside: SQLCommand[] = []): Promise<T> {
  await withDatabase(db => db.write([
    ...alongside, { sql: 'INSERT OR REPLACE INTO readings VALUES (?, ?, ?)', params: [vin, reading.kind, encode(answer)] },
  ])).catch(() => undefined);
  return answer;
}

export async function saveGarage(owner: string, cars: Car[]): Promise<void> {
  await withDatabase(db => db.write([
    { sql: 'DELETE FROM cars WHERE account = ?', params: [owner] },
    ...cars.map((car, position) => ({ sql: 'INSERT INTO cars VALUES (?, ?, ?, ?)', params: [owner, car.vin, position, encode(car)] })),
  ])).catch(() => undefined);
}

export async function storedGarage(owner: string): Promise<{ car: Car; carCount: number } | null> {
  const found = await withDatabase(db => db.query('SELECT vin, car FROM cars WHERE account = ? ORDER BY position', [owner])).catch(() => null);
  return garageOf(found?.rows ?? []);
}

/** The garage and its first car's readings. One statement reads them, so that they are of the same moment. */
export async function savedVehicle(owner: string): Promise<Result<'savedVehicle'>> {
  const found = owner ? await withDatabase(db => db.query(
    `SELECT vin, car, position, NULL AS kind, NULL AS answer FROM cars WHERE account = ?
     UNION ALL
     SELECT vin, NULL, NULL, kind, answer FROM readings
     WHERE vin = (SELECT vin FROM cars WHERE account = ? ORDER BY position LIMIT 1)
     ORDER BY position`, [owner, owner],
  )).catch(() => null) : null;
  const rows = found?.rows ?? [], garage = garageOf(rows.filter(([, car]) => car !== null));
  const answers = new Map(garage ? rows.map(([, , , kind, answer]) => [kind, answer]) : []);
  const saved = <T>(reading: Reading<T>): T => restored(reading, answers.get(reading.kind)) ?? reading.empty;
  return {
    garage: { ok: !!garage, status: garage ? 200 : 0, error: '', car: garage?.car ?? noCar, carCount: garage?.carCount ?? 0, askedMs: 0 },
    status: saved(statusReading),
    tires: saved(tiresReading),
    engine: saved(engineReading),
    spec: saved(specReading),
    services: saved(servicesReading),
    climate: saved(climateReading),
  };
}

/** Loads earlier closure rows for one car and folds `reported` over them */
export async function foldClosures(vin: string, at: number, reported: Section[]): Promise<{ sections: Section[]; staleMs: number; commands: SQLCommand[] }> {
  const found = await withDatabase(db => db.query('SELECT category, section, ord, position, position_at, lock, lock_at FROM closures WHERE vin = ? ORDER BY ord', [vin])).catch(() => null);
  const prior = (found?.rows ?? []).map(([category, section, order, position, positionAt, lock, lockAt]): HeldClosure => ({
    category: String(category),
    section: String(section),
    order: Number(order),
    position: position === null ? undefined : { value: String(position), at: Number(positionAt) },
    lock: lock === null ? undefined : { value: String(lock), at: Number(lockAt) },
  }));
  const { sections, staleMs, commands } = mergeClosures(vin, prior, at, reported);
  return { sections, staleMs, commands };
}

/** Empties what came from the account, as it signs out */
export async function forgetVehicles(): Promise<void> {
  resetDemo();
  turn.snapshot = undefined;
  await withDatabase(db => db.write([
    { sql: 'DELETE FROM cars' },
    { sql: 'DELETE FROM readings' },
    { sql: 'DELETE FROM closures' },
    { sql: 'DELETE FROM api_snapshots' },
  ])).catch(() => undefined);
}

/** Lexy shows the account's first car */
function garageOf(cars: SQLValue[][]): { car: Car; carCount: number } | null {
  if (!cars.length) {
    return null;
  }
  const [vin, value] = cars[0], saved = decode(value);
  if (!vin || saved.vin !== vin) {
    return null;
  }
  return { car: { ...carOf(saved), description: text(saved.description), capabilities: list(saved.capabilities).map(text) }, carCount: cars.length };
}

/** The profile fields that a car's record and Lexus's vehicle list share */
export function carOf(profile: Json): Car {
  return {
    vin: text(profile.vin),
    brand: text(profile.brand) || 'L',
    generation: text(profile.generation),
    region: text(profile.region),
    asiCode: text(profile.asiCode),
    hwType: text(profile.hwType),
    nickName: text(profile.nickName),
    modelName: text(profile.modelName),
    modelYear: text(profile.modelYear),
    description: text(profile.displayModelDescription),
    color: text(profile.color),
    image: text(profile.image),
    fuelType: text(profile.fuelType),
    grade: text(profile.grade),
    modelCode: text(profile.modelCode),
    capabilities: [],
  };
}

export const noCar = carOf({});

// Bump when a row's meaning changes, so that an older one costs its read a refresh instead of being misread. Rows
// without a version have this one's meaning.
const CACHE_VERSION = 1;

const encode = (value: object): string => JSON.stringify({ ...value, cacheVersion: CACHE_VERSION });

// {} for a row that is missing, damaged or of another version
function decode(row: SQLValue | undefined): Json {
  const saved = record(parse(text(row)));
  return (saved.cacheVersion ?? CACHE_VERSION) === CACHE_VERSION ? saved : {};
}

function restored<T>(reading: Reading<T>, row: SQLValue | undefined): T | null {
  const saved = decode(row);
  return saved.ok === true ? reading.restore(saved) : null;
}
