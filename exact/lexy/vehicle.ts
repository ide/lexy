// The car: what Lexus's servers last heard from it, and what a person asks of it
import type { Result } from './app.contract.d.ts';
import {
  account, accountHeaders, authorized, datetime, failure, groupReads, HttpError, isDemo, subscriptionHeaders, vehicleHeaders,
  CLIMATE_URL, COMMAND_URL, ENGINE_URL, GARAGE_URL, NICKNAME_URL, REFRESH_STATUS_URL, SPEC_URL, STATUS_URL, SUBSCRIPTIONS_URL, TIRES_URL,
} from './lexus';
import {
  carOf, climateReading, decodeClimate, decodeEngine, engineReading, foldClosures, noCar, saveGarage, savedVehicle, saveReading,
  servicesReading, specReading, statusReading, storedGarage, storedReading, tiresReading, type Reading,
} from './readings';
import { traced, type Call, type Trace } from './reports';
import { httpStatus, logSession } from './session-log';
import { currentSession } from './sign-in';
import { turn } from './turn';
import { epochMs, hasReading, list, number, record, text, type Json } from './wire';

type Car = Result<'garage'>['car'];

// The remote controls that Lexy knows, in the order that More controls names them
const CAPABILITIES = [
  'doorLockUnlockCapable', 'remoteEngineStartStop', 'trunkLockUnlockCapable', 'lightsCapable', 'hazardCapable',
  'hornCapable', 'buzzerCapable', 'moonroofCloseCapable', 'powerWindowsCloseCapable', 'powerWindowsOpenCapable',
];
const canStartEngine = (car: Car): boolean => car.capabilities.includes('remoteEngineStartStop');
/** What every refresh of the dashboard reads */
const dashboardReads = (car: Car): string[] => [STATUS_URL, TIRES_URL, CLIMATE_URL, ...(canStartEngine(car) ? [ENGINE_URL] : [])];

// --- Reads -----------------------------------------------------------------------

export async function garage(at: number): Promise<Result<'garage'>> {
  const owner = account();
  if (!owner) {
    return { ok: false, status: 401, error: 'Signed out', car: noCar, carCount: 0, askedMs: at };
  }
  try {
    const cars = await traced({ endpoint: 'garage', url: GARAGE_URL, method: 'GET', at, failed: 'garage-read' }, async trace => {
      const { payload } = trace.body = await authorized(at, GARAGE_URL, { method: 'GET', headers: accountHeaders() });
      if (!Array.isArray(payload) || payload.some(profile => !text(record(profile).vin))) {
        throw new HttpError(200, 'Lexus returned an incomplete vehicle list. Try again.');
      }
      const cars = payload.map(profile => discovered(record(profile)));
      await saveGarage(owner, cars);
      trace.detail = `cars=${cars.length}`;
      return cars;
    });
    const car = cars.at(0);
    if (!car) {
      turn.snapshot = undefined;
    } else if (car.vin !== turn.snapshot?.vin && !isDemo()) {
      groupReads(car, [...dashboardReads(car), SPEC_URL], subscriptionHeaders(car, at));
    }
    return { ok: true, status: 200, error: '', car: car ?? noCar, carCount: cars.length, askedMs: at };
  } catch (e) {
    const kept = await storedGarage(owner);
    return { ...failure(e), car: kept?.car ?? noCar, carCount: kept?.carCount ?? 0, askedMs: at };
  }
}

function discovered(profile: Json): Car {
  const on = new Map(Object.entries(record(profile.extendedCapabilities)));
  return { ...carOf(profile), capabilities: CAPABILITIES.filter(name => on.get(name) === true) };
}

export async function status(car: Car, askedAt: number): Promise<Result<'status'>> {
  if (!car.vin) {
    return statusReading.empty;
  }
  const at = wallTime(askedAt);
  try {
    return await traced({ endpoint: 'status', url: STATUS_URL, method: 'GET', at, car, failed: 'status-read' }, async trace => {
      const body = trace.body = await authorized(at, STATUS_URL, { method: 'GET', headers: vehicleHeaders(car) });
      const found = record(record(body.payload).status), telemetry = record(found.telemetry);
      // Lexus's key for the driving range is `rage`
      const fuel = record(telemetry.fugage), range = record(telemetry.rage), odometer = record(telemetry.odo);
      const occurredMs = epochMs(found.occurrenceDate);
      if (occurredMs <= 0 || !Array.isArray(found.vehicleStatus) || ![fuel, range, odometer].every(({ value }) => hasReading(value))) {
        throw new HttpError(200, 'Lexus returned an incomplete status snapshot. Try again.');
      }
      const reported = found.vehicleStatus.map(record).flatMap(({ category, sections }) => list(sections).map(record).map(({ section, values }) => ({
        category: text(category), section: text(section), values: list(values).map(value => text(record(value).value)), at: 0,
      })));
      const trip = (name: string): number => number(reported.find(({ category, section }) => category === 'Trip Details' && section === name)?.values[0]);
      const { sections, staleMs, commands } = await foldClosures(car.vin, occurredMs, reported);
      trace.detail = `sections=${sections.length}`;
      return saveReading(statusReading, car.vin, {
        ok: true,
        status: 200,
        error: '',
        occurredMs,
        fetchedMs: at,
        fuel: number(fuel.value),
        range: number(range.value),
        rangeUnit: text(range.unit),
        odometer: number(odometer.value),
        odometerUnit: text(odometer.unit),
        caution: number(found.cautionOverallCount),
        latitude: number(found.latitude),
        longitude: number(found.longitude),
        tripA: trip('Trip A'),
        tripB: trip('Trip B'),
        sections,
        closuresStaleMs: staleMs,
        askedMs: at,
      }, commands);
    });
  } catch (e) {
    const { status, error } = failure(e), kept = await storedReading(statusReading, car.vin);
    return { ...(kept ?? { ...statusReading.empty, fetchedMs: at }), status, error, askedMs: at };
  }
}

export function tires(car: Car, at: number): Promise<Result<'tires'>> {
  return keepingLast(tiresReading, { url: TIRES_URL, at, car }, async trace => {
    const payload = trace.body = await vehiclePayload(car, at, TIRES_URL);
    const pressures = [
      ['flTirePressure', record(payload.flTirePressure)], ['frTirePressure', record(payload.frTirePressure)],
      ['rlTirePressure', record(payload.rlTirePressure)], ['rrTirePressure', record(payload.rrTirePressure)],
    ] as const;
    const reported = pressures.filter(([, { value }]) => hasReading(value));
    const status = text(payload.tirePressureStatus);
    if (!status || !reported.length) {
      throw new HttpError(200, 'Lexus returned incomplete tire pressures. Try refreshing the vehicle.');
    }
    trace.detail = `tires=${reported.length}`;
    return {
      ok: true, status, unit: text(reported[0][1].unit),
      tires: reported.map(([position, tire]) => ({ position, value: number(tire.value), low: tire.displayLowTirePressureWarning === true })),
    };
  });
}

export async function engine(car: Car, askedAt: number): Promise<Result<'engine'>> {
  if (!canStartEngine(car)) {
    return engineReading.empty;
  }
  const at = wallTime(askedAt);
  return keepingLast(engineReading, { url: ENGINE_URL, at, car }, async trace => {
    const payload = trace.body = await vehiclePayload(car, at, ENGINE_URL);
    const decoded = decodeEngine(payload, epochMs(payload.date), at);
    if (!decoded) {
      throw new HttpError(200, 'Lexus returned an unknown engine status. Try refreshing the vehicle.');
    }
    trace.detail = `status=${decoded.status}`;
    return decoded;
  });
}

export function climate(car: Car, at: number): Promise<Result<'climate'>> {
  return keepingLast(climateReading, { url: CLIMATE_URL, at, car }, async trace => {
    const body = trace.body = await authorized(at, CLIMATE_URL, { method: 'GET', headers: vehicleHeaders(car) });
    const decoded = decodeClimate(record(body.payload ?? body));
    if (!decoded) {
      throw new HttpError(200, 'Lexus returned incomplete climate settings. Try again.');
    }
    trace.detail = `on=${decoded.on}`;
    return decoded;
  });
}

export function spec(car: Car, at: number): Promise<Result<'spec'>> {
  return keepingLast(specReading, { url: SPEC_URL, at, car }, async trace => {
    const payload = trace.body = await vehiclePayload(car, at, SPEC_URL);
    const items = [payload.vehicleSpecifications, payload.additionalDetails].flatMap(section => list(record(section).dataItems))
      .map(record).map(item => ({ name: text(item.dataName), value: text(item.dataValue) }));
    trace.detail = `items=${items.length}`;
    return { ok: true, items };
  });
}

export async function services(car: Car, at: number): Promise<Result<'services'>> {
  const headers = subscriptionHeaders(car, at);
  if (!headers) {
    return servicesReading.empty;
  }
  return keepingLast(servicesReading, { url: SUBSCRIPTIONS_URL, at, car }, async trace => {
    const payload = trace.body = record((await authorized(at, SUBSCRIPTIONS_URL, { method: 'GET', headers })).payload);
    const buckets = [['paid', payload.paidSubscriptions], ['trial', payload.trialSubscriptions], ['complimentary', payload.complimentarySubscriptions]] as const;
    const items = buckets.flatMap(([bucket, subscriptions]) => list(subscriptions).map(record).map(subscription => ({
      bucket,
      name: text(subscription.displayProductName) || text(subscription.productName),
      status: capitalized(text(subscription.status).trim()) || 'Unknown',
      endMs: epochMs(subscription.subscriptionEndDate),
    })));
    trace.detail = `items=${items.length}`;
    return { ok: true, items: items.filter(item => item.name) };
  });
}

const capitalized = (word: string): string => word.slice(0, 1).toUpperCase() + word.slice(1).toLowerCase();

async function vehiclePayload(car: Car, at: number, url: string): Promise<Json> {
  return record((await authorized(at, url, { method: 'GET', headers: vehicleHeaders(car) })).payload);
}

// Save what the read answers, or answer what an earlier one saved
async function keepingLast<T extends object>(reading: Reading<T>, call: Pick<Call, 'url' | 'at'> & { car: Car }, read: (trace: Trace) => Promise<T>): Promise<T> {
  const { vin } = call.car;
  if (!vin) {
    return reading.empty;
  }
  try {
    return await saveReading(reading, vin, await traced({ ...call, endpoint: reading.kind, method: 'GET', failed: `${reading.kind}-read` }, read));
  } catch {
    return (await storedReading(reading, vin)) ?? reading.empty;
  }
}

// Contract's clock stops while the device sleeps, so a read asked just after may carry a time that has passed
const wallTime = (at: number): number => Math.max(at, Date.now());

// --- Writes ----------------------------------------------------------------------

export async function command(car: Car, name: string, at: number): Promise<Result<'command'>> {
  const call: Call = {
    endpoint: 'command', url: COMMAND_URL, method: 'POST', at, car, failed: `cmd=${name}`, category: 'command-error', reportAs: `command:${name}`,
  };
  try {
    const returnCode = await traced(call, async trace => {
      const body = trace.body = await authorized(at, COMMAND_URL, {
        method: 'POST',
        headers: vehicleHeaders(car),
        body: JSON.stringify({ command: name, autoFixPopup: false, ...(name === 'buzzer-warning' ? { beepCount: 10 } : {}) }),
      });
      const code = text(record(body.payload).returnCode) || text(body.returnCode);
      trace.detail = `cmd=${name} returnCode=${code || 'none'}`;
      // Lexus can refuse a command in a 200 reply, which the screen words by its code
      if (code !== '' && code !== '000000') {
        trace.refused = { error: `returnCode=${code}`, report: `Remote command ${name} returned ${code}` };
      }
      return code;
    });
    return { ok: true, status: 200, error: '', command: name, returnCode, at };
  } catch (e) {
    return { ...failure(e), command: name, returnCode: '', at };
  }
}

/** Asks the car to report, which wakes it. The screens read again after every attempt: all of the dashboard, or for a lock's poll the status and the tires. */
export async function prime(car: Car, at: number, isRefresh: boolean): Promise<Result<'prime'>> {
  try {
    await traced({ endpoint: 'prime', url: REFRESH_STATUS_URL, method: 'POST', at, car, failed: 'refresh-status' }, async trace => {
      trace.body = await authorized(at, REFRESH_STATUS_URL, { method: 'POST', headers: vehicleHeaders(car), body: JSON.stringify({ autoFixPopup: false }) });
      trace.detail = `refresh=${isRefresh}`;
    });
    return { ok: true, status: 200, error: '', at };
  } catch (e) {
    return { ...failure(e), at };
  } finally {
    if (turn.snapshot?.vin === car.vin) {
      groupReads(car, isRefresh ? dashboardReads(car) : [STATUS_URL, TIRES_URL]);
    }
  }
}

export async function rename(car: Car, name: string, at: number): Promise<Result<'rename'>> {
  try {
    await traced({ endpoint: 'rename', url: NICKNAME_URL, method: 'PUT', at, car, failed: 'rename-failed' }, async trace => {
      const guid = account();
      if (!guid) {
        throw new Error('This session has no customer GUID to rename a vehicle with.');
      }
      trace.body = await authorized(at, NICKNAME_URL, {
        method: 'PUT',
        headers: { ...accountHeaders(), 'X-BRAND': car.brand, DATETIME: datetime(at) },
        body: JSON.stringify({ nickName: name, guid, vin: car.vin }),
      });
      trace.detail = 'rename-ok';
    });
    return { ok: true, status: 200, error: '' };
  } catch (e) {
    return failure(e);
  }
}

export async function setClimate(car: Car, raw: string, on: boolean, temperature: number, front: boolean, rear: boolean, at: number): Promise<Result<'setClimate'>> {
  const call: Call = { endpoint: 'climate-write', url: CLIMATE_URL, method: 'PUT', at, car, failed: 'climate-write-failed', category: 'command-error' };
  try {
    return await traced(call, async trace => {
      const settings = record(JSON.parse(raw)), defrost = new Map<unknown, boolean>([['frontDefrost', front], ['rearDefrost', rear]]);
      settings.settingsOn = on;
      settings.temperature = temperature;
      settings.acOperations = list(settings.acOperations).map(record).map(operation => (operation.categoryName !== 'defrost' ? operation : {
        ...operation,
        acParameters: list(operation.acParameters).map(record).map(found => (defrost.has(found.name) ? { ...found, enabled: defrost.get(found.name) } : found)),
      }));
      trace.body = await authorized(at, CLIMATE_URL, { method: 'PUT', headers: vehicleHeaders(car), body: JSON.stringify(settings) });
      trace.detail = `on=${on} temp=${temperature}`;
      const accepted = decodeClimate(settings);
      return accepted ? saveReading(climateReading, car.vin, accepted) : climateReading.empty;
    });
  } catch {
    return climateReading.empty;
  }
}

// --- In the background -------------------------------------------------------------

/** Reads what Lexus's servers have, for the next launch to start from. It never asks the car itself, which would wake it. */
export async function backgroundRefresh(): Promise<boolean> {
  const at = Date.now();
  const { signedIn, demo } = await currentSession(at);
  if (!signedIn || demo) {
    return true;
  }
  let { car } = (await savedVehicle(account())).garage;
  if (!car.vin) {
    const found = await garage(at);
    car = found.car;
    if (!car.vin) {
      await logSession(at, 'background refresh', found.ok ? 'no vehicle on account' : `garage failed (${httpStatus(found.status)})`);
      return found.ok;
    }
  }
  groupReads(car, dashboardReads(car));
  const read = await status(car, at);
  const ok = read.ok && read.status === 200 && !read.error;
  const answered = [
    ok ? 'status' : `status ${httpStatus(read.status)}`,
    (await tires(car, at)).ok ? 'tires' : 'tires unavailable',
    (await climate(car, at)).ok ? 'climate' : 'climate unavailable',
    ...(canStartEngine(car) ? [(await engine(car, at)).ok ? 'engine' : 'engine unavailable'] : []),
  ];
  // iOS may suspend the app as soon as this answers
  await logSession(at, 'background refresh', `${ok ? 'updated' : 'failed'}: ${answered.join(', ')}`);
  return ok;
}

// --- Developer Tools ----------------------------------------------------------------

/** Settings → Developer Tools → Data State: the garage changed only where the screens look, so they run as they would */
export function debugGarage(state: string, real: Result<'garage'>): Result<'garage'> {
  const blank = { ...real, car: noCar, carCount: 0 }, failed = { ok: false, status: 503, error: 'Service Unavailable' };
  switch (state) {
    case 'error-cached':
      return { ...real, ...failed };
    case 'loading':
    case 'offline-empty':
      return blank;
    case 'error-empty':
      return { ...blank, ...failed };
    case 'no-vehicle':
      return { ...blank, ok: true, status: 200, error: '' };
    default:
      return real;
  }
}
