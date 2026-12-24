// What a problem report says: the fields the reporting server takes, within its limits, and the redaction that every body,
// message and address passes before it is kept or sent. A report may show what a car is and how its readings look, but
// not whose it is or where.
import type { Result } from './app.contract.d.ts';
import { list, parse, record, text, type Json } from './wire';

type SavedVehicle = Result<'savedVehicle'>;
type Car = SavedVehicle['garage']['car'];

export interface TraceEntry {
  at: number;
  kind: string;
  endpoint: string;
  method: string;
  status: number;
  detail: string;
  error: string;
}

/** The latest success and failure of one endpoint */
export interface EndpointSnapshot {
  endpoint: string;
  ok: boolean;
  status: number;
  at: number;
  error: string;
  payload: unknown;
  failAt: number;
  failStatus: number;
  failError: string;
  failPayload: unknown;
}

/** What the app knows as a report is made */
export interface Evidence {
  at: number;
  deviceId: string;
  app: { version: string; exactVersion: string; demo: boolean; signedIn: boolean; route: string; warning: string; online: boolean; visibility: string };
  device: { model: string; hardwareId: string; osVersion: string; locale: string; timezone: string };
  car: Car;
  saved: SavedVehicle;
  trace: TraceEntry[];
  sessionEvents: { at: number; kind: string; detail: string }[];
  snapshots: EndpointSnapshot[];
}

export interface ReportContent extends Evidence {
  id: string;
  trigger: 'auto' | 'user';
  category: string;
  fingerprint: string;
  errorSummary: string;
  userNote?: string;
  userCar?: string;
}

/** The reporting server's fields */
export interface Report {
  id: string;
  device_id: string;
  trigger: 'auto' | 'user';
  category: string;
  fingerprint: string;
  user_note: string | null;
  user_car: string | null;
  vehicle_summary: string;
  app_version: string;
  error_summary: string;
  meta_json: string;
  trace_json: string;
  snapshots_json: string;
}

// In bytes, under the characters that the server takes in one field (exact/reports-backend/schema.ts)
const FIELD_LIMIT = 28_500;

export function buildReport(content: ReportContent): Report {
  const { id, at, deviceId, trigger, category, fingerprint, app, device, car, saved } = content;
  const meta = {
    schemaVersion: 1,
    capturedAt: at,
    capturedIso: new Date(at).toISOString(),
    deviceId,
    trigger,
    category,
    app,
    device,
    garage: { carCount: saved.garage.carCount, car: reportedCar(car) },
    decodedState: redactValue(decodedState(saved)),
  };
  return {
    id,
    device_id: deviceId,
    trigger,
    category: category.slice(0, 60),
    fingerprint,
    user_note: redactText((content.userNote ?? '').trim()).slice(0, 3900) || null,
    user_car: (redactText((content.userCar ?? '').trim()).slice(0, 195) || defaultCarOf(car)) || null,
    vehicle_summary: words([car.brand, car.modelYear, car.modelName, car.generation, car.fuelType]).slice(0, 250) || 'none',
    app_version: app.version.slice(0, 60),
    error_summary: redactText(content.errorSummary.trim()).slice(0, 950),
    meta_json: boundedJson(meta),
    trace_json: boundedTrace(content.trace, content.sessionEvents.map(event => ({ ...event, detail: redactText(event.detail) }))),
    snapshots_json: boundedSnapshots(content.snapshots),
  };
}

/** The report as its sender sees it before sending, or copies it */
export function formatReportPreview(report: Report): string {
  return JSON.stringify({
    device_id: report.device_id,
    trigger: report.trigger,
    category: report.category,
    vehicle_summary: report.vehicle_summary,
    user_car: report.user_car,
    error_summary: report.error_summary,
    meta: parse(report.meta_json),
    trace: parse(report.trace_json),
    snapshots: parse(report.snapshots_json),
  }, null, 2);
}

/** "2026 Lexus IS 350 F SPORT"; "" before there is a car */
export function defaultCarOf(car: Car): string {
  const make = car.brand === 'T' ? 'Toyota' : car.brand === 'L' ? 'Lexus' : car.brand;
  return car.vin ? words([car.modelYear, make, car.modelName, car.grade]).slice(0, 190) : '';
}

/** Names a problem by its parts, so that the same one is recognized */
export function fingerprintOf(parts: string[]): string {
  return parts.map(part => part.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '')).filter(Boolean).join(':').slice(0, 155) || 'unknown';
}

const words = (parts: string[]): string => parts.map(part => part.trim()).filter(Boolean).join(' ');

// Name each field to show, so that one added to the profile later stays out until it is considered
function reportedCar(car: Car): Json {
  const { vin, brand, generation, region, asiCode, hwType, modelName, modelYear, description, color, fuelType, grade, modelCode, capabilities } = car;
  return { vin: maskVin(vin), brand, generation, region, asiCode, hwType, modelName, modelYear, description, color, fuelType, grade, modelCode, capabilities };
}

// The saved answers, without a location or a whole settings object
function decodedState({ garage, status, tires, engine, climate, spec, services }: SavedVehicle): Json {
  const { ok, on, temperature, unit, min, max, step, front, frontEnabled, rear, rearEnabled } = climate;
  return {
    garage: { ok: garage.ok, status: garage.status, error: garage.error, carCount: garage.carCount },
    status: {
      ok: status.ok, status: status.status, error: status.error, occurredMs: status.occurredMs, fetchedMs: status.fetchedMs,
      fuel: status.fuel, range: status.range, rangeUnit: status.rangeUnit, odometer: status.odometer, odometerUnit: status.odometerUnit,
      caution: status.caution, hasLocation: status.latitude !== 0 || status.longitude !== 0, sectionsCount: status.sections.length,
      sections: status.sections.map(({ category, section, values }) => ({ category, section, values })),
    },
    tires,
    engine,
    climate: { ok, on, temperature, unit, min, max, step, front, frontEnabled, rear, rearEnabled },
    specCount: spec.items.length,
    servicesCount: services.items.length,
  };
}

// --- Limits ------------------------------------------------------------------------

/** The value as JSON, or a JSON object holding the start of it when it is over `limit` bytes */
export function boundedJson(value: unknown, limit = FIELD_LIMIT): string {
  const json = JSON.stringify(value);
  if (byteLength(json) <= limit) {
    return json;
  }
  const room = Math.max(256, limit - 120);
  let preview = json.slice(0, room);
  while (byteLength(preview) > room) {
    preview = preview.slice(0, Math.floor(preview.length * 0.9));
  }
  return JSON.stringify({ truncated: true, originalBytes: byteLength(json), preview });
}

// Leave out the oldest entries until the rest fit
function boundedTrace(trace: TraceEntry[], session: Evidence['sessionEvents']): string {
  const newest = <T>(entries: T[]): T[] => entries.slice(0, Math.max(10, Math.floor(entries.length * 0.65)));
  for (let pass = 0; pass < 8; pass++) {
    const json = JSON.stringify({ trace, session });
    if (byteLength(json) <= FIELD_LIMIT) {
      return json;
    }
    [trace, session] = [newest(trace), newest(session)];
  }
  return boundedJson({ trace: trace.slice(0, 15), session: session.slice(0, 15) });
}

// Put failures first, then leave out the replies that explain the least until the rest fit
function boundedSnapshots(snapshots: EndpointSnapshot[]): string {
  const hasFailed = ({ ok, failAt }: EndpointSnapshot): boolean => failAt > 0 || !ok;
  const latest = ({ at, failAt }: EndpointSnapshot): number => Math.max(at, failAt);
  const sorted = [...snapshots].sort((a, b) => Number(hasFailed(b)) - Number(hasFailed(a)) || latest(b) - latest(a));
  const all = JSON.stringify(sorted);
  if (byteLength(all) <= FIELD_LIMIT) {
    return all;
  }
  const trimmed = JSON.stringify(sorted.map(snapshot => (snapshot.failPayload === null ? snapshot : { ...snapshot, payload: '[omitted-for-size]' })));
  if (byteLength(trimmed) <= FIELD_LIMIT) {
    return trimmed;
  }
  return boundedJson(sorted.map(snapshot => ({ ...snapshot, ...(hasFailed(snapshot) ? { payload: undefined } : { payload: '[ok-omitted-for-size]', failPayload: undefined }) })));
}

const byteLength = (value: string): number => new TextEncoder().encode(value).length;

// --- Redaction ----------------------------------------------------------------------

const REDACTED_KEYS = new Set([
  'authorization', 'cookie', 'setcookie', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'tokenid', 'authid',
  'iplanetdirectorypro', 'csrf', 'password', 'secret', 'passcode', 'pin', 'otp',
  'email', 'emailaddress', 'mail', 'phone', 'phonenumber', 'mobile', 'mobilenumber', 'telephone',
  'address', 'street', 'streetaddress', 'addressline1', 'addressline2', 'city', 'postalcode', 'zipcode', 'zip',
  'nickname', 'firstname', 'lastname', 'fullname', 'customername', 'ownername',
  'licenseplate', 'plate', 'apikey', 'xapikey',
  'imei', 'iccid', 'imsi', 'msisdn', 'deviceid', 'pushnotificationtoken', 'fcmtoken', 'apnstoken',
]);

const GUID_KEYS = new Set([
  'guid', 'xguid', 'subscriberguid', 'customerguid', 'ownerguid', 'extensiontmsguid', 'customerid', 'accountid', 'userid', 'primarydriverguid',
]);

const COORDINATE_KEYS = new Set(['latitude', 'longitude', 'lat', 'lon', 'lng', 'parkedlatitude', 'parkedlongitude']);
const IMAGE_KEYS = new Set(['image', 'imageurl', 'iconurl']);
const VIN_KEY = /(?:^|[_-])vin(?:$|[_-])/i;

/** A JSON value without what identifies a person: by the name of each field, then by the look of the text */
export function redactValue(value: unknown, key = '', depth = 0): unknown {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  const given = typeof value === 'string' ? value.trim() : '';
  if (COORDINATE_KEYS.has(name)) {
    return parseFloat(String(value)) ? '[redacted-coord:present]' : '[redacted-coord:zero]';
  }
  if (VIN_KEY.test(key)) {
    return maskVin(given);
  }
  if (GUID_KEYS.has(name)) {
    return given && `guid:${sha256Hex(`guid:${given}`).slice(0, 8)}`;
  }
  if (REDACTED_KEYS.has(name)) {
    return value === null || value === undefined || value === '' ? '' : '[redacted]';
  }
  if (typeof value === 'string') {
    const redacted = IMAGE_KEYS.has(name) ? redactUrl(value) : redactText(value);
    return redacted.length > 2000 ? `${redacted.slice(0, 2000)}…[truncated:${redacted.length}]` : redacted;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (depth >= 8) {
    return '[max-depth]';
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 50).map(item => redactValue(item, '', depth + 1));
    return value.length > 50 ? [...items, `[+${value.length - 50} more items]`] : items;
  }
  const entries = Object.entries(value);
  return Object.fromEntries([
    ...entries.slice(0, 80).map(([field, held]): [string, unknown] => [field, redactValue(held, field, depth + 1)]),
    ...(entries.length > 80 ? [['_truncatedKeys', entries.length - 80] as const] : []),
  ]);
}

/** A sign-in step without its answers and tokens: what Lexus asked, and whether anything was filled in */
export function redactAuthNode(node: unknown): Json {
  const { authId, tokenId, stage, header, code, reason, message, callbacks } = record(node);
  const worded = (value: unknown): string | undefined => (typeof value === 'string' ? redactText(value) : undefined);
  return {
    hasAuthId: text(authId) !== '',
    hasTokenId: text(tokenId) !== '',
    stage: typeof stage === 'string' ? stage : undefined,
    header: worded(header),
    code,
    reason: worded(reason),
    message: worded(message),
    callbacks: list(callbacks).map(record).map(({ type, output, input }) => ({
      type: text(type),
      output: list(output).map(record).map(({ name, value }) => ({ name: text(name), value: redactValue(value) })),
      input: list(input).map(record).map(({ name, value }) => ({ name: text(name), hasValue: value !== undefined && value !== null && value !== '' })),
    })),
  };
}

export function redactText(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]')
    .replace(/https?:\/\/[^\s"'<>]+/g, redactUrl)
    // An address that Lexus has already masked, such as "j***@example.com", too
    .replace(/[A-Za-z0-9._%*+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    // Ten or more digits however they are grouped, or a masked number's last digits, but not a date or an epoch time
    .replace(/(?:\+?\d[\d\s().-]{8,}\d|\*{2,}[\s.-]*\*{2,}[\s.-]*\d{2,4})/g, found =>
      (/^\d{4}-\d{2}-\d{2}/.test(found) || /^\d{10,13}$/.test(found) ? found : '[redacted-phone]'))
    // Seventeen characters with a letter past F and a digit, so that a hash is not taken for a VIN
    .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, found => (/[GHJ-NPR-Z]/.test(found) && /\d/.test(found) ? maskVin(found) : found));
}

/** The address without its query, which can carry a token */
export function redactUrl(address: string): string {
  try {
    const { origin, pathname } = new URL(address);
    return `${origin}${pathname}`;
  } catch {
    return address.split(/[?#]/, 1)[0];
  }
}

/** The maker, the model year and a hash, which tell a kind of car and whether two reports are of the same one */
export function maskVin(vin: string): string {
  const cleaned = vin.trim().toUpperCase();
  if (!cleaned) {
    return '';
  }
  const hash = sha256Hex(`vin:${cleaned}`).slice(0, 6);
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(cleaned) ? `${cleaned.slice(0, 3)}••••••${cleaned.slice(9, 10)} [${hash}]` : `[vin:${hash}]`;
}

const ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** SHA-256 (FIPS 180-4). The platform's own is asynchronous, which a replacement function in `redactText` cannot wait for. */
export function sha256Hex(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const padded = new DataView(new ArrayBuffer(Math.ceil((bytes.length + 9) / 64) * 64));
  bytes.forEach((byte, i) => padded.setUint8(i, byte));
  padded.setUint8(bytes.length, 0x80);
  padded.setUint32(padded.byteLength - 4, bytes.length * 8);

  const rotate = (word: number, by: number): number => (word >>> by) | (word << (32 - by));
  let hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  for (let block = 0; block < padded.byteLength; block += 64) {
    const words = Array.from({ length: 16 }, (_, i) => padded.getUint32(block + i * 4));
    while (words.length < 64) {
      const early = words.at(-15)!, late = words.at(-2)!;
      const mixed = (rotate(early, 7) ^ rotate(early, 18) ^ (early >>> 3)) + (rotate(late, 17) ^ rotate(late, 19) ^ (late >>> 10));
      words.push((words.at(-16)! + words.at(-7)! + mixed) >>> 0);
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (const [i, word] of words.entries()) {
      const first = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + ROUND_CONSTANTS.at(i)! + word;
      const second = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + first) >>> 0, c, b, a, (first + second) >>> 0];
    }
    hash = [a, b, c, d, e, f, g, h].map((word, i) => (word + hash.at(i)!) >>> 0);
  }
  return hash.map(word => word.toString(16).padStart(8, '0')).join('');
}
