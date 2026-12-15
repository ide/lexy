// Redacted diagnostics, trace collection, automatic issue filing, and user
// feedback delivery for Lexy (backed by Expo-hosted Snapback 6).
//
// Invariants:
// - Never throws or blocks user-visible vehicle flows if reporting fails or the
//   reporting server is unreachable.
// - Every payload is recursively scrubbed of secrets, tokens, cookies, emails,
//   phone numbers, nicknames, street addresses, and GPS coordinates before
//   persisting or uploading. VINs are masked to WMI + model-year char + hash.
// - Every SQL statement uses only operations permitted by Storage.swift's
//   SQLite authorizer (no aggregate/scalar functions besides coalesce).

export type ReportTrigger = 'auto' | 'user';

export interface DiagnosticTraceEntry {
  at: number;
  kind: string;
  endpoint: string;
  method: string;
  status: number;
  durationMs: number;
  detail: string;
  error: string;
}

export interface EndpointSnapshot {
  endpoint: string;
  ok: boolean;
  status: number;
  at: number;
  durationMs: number;
  error: string;
  payload: unknown;
  failAt: number;
  failStatus: number;
  failError: string;
  failPayload: unknown;
}

export interface DiagnosticContext {
  appVersion: string;
  exactVersion: string;
  deviceModel: string;
  osVersion: string;
  hardwareId: string;
  locale: string;
  timezone: string;
  route: string;
  warning: string;
  online: boolean;
  visibility: string;
  signedIn: boolean;
  demo: boolean;
  car: {
    vin: string;
    brand: string;
    generation: string;
    region: string;
    asiCode: string;
    hwType: string;
    nickName: string;
    modelName: string;
    modelYear: string;
    description: string;
    color: string;
    fuelType: string;
    grade: string;
    modelCode: string;
    capabilities: string[];
  };
  carCount: number;
  decodedState: Record<string, unknown>;
}

export interface BuiltReport {
  id: string;
  device_id: string;
  trigger: ReportTrigger;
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

// --- Pure-JS synchronous SHA-256 (FIPS 180-4) --------------------------------
// Keeps redaction synchronous across Ibex, Node, Bun, and browser runtimes.

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.codePointAt(i)!;
    if (cp > 0xffff) i++;
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

export function utf8ByteLength(text: string): number {
  let len = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!;
    if (cp > 0xffff) i++;
    len += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return len;
}

export function sha256Hex(text: string): string {
  const bytes = utf8Bytes(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  const view = new DataView(padded.buffer);
  view.setUint8(bytes.length, 0x80);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new DataView(new ArrayBuffer(64 * 4));
  const getW = (i: number) => w.getUint32(i * 4, false);
  const setW = (i: number, v: number) => { w.setUint32(i * 4, v >>> 0, false); };

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) setW(i, view.getUint32(offset + i * 4, false));
    for (let i = 16; i < 64; i++) {
      const w15 = getW(i - 15);
      const w2 = getW(i - 2);
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      setW(i, (getW(i - 16) + s0 + getW(i - 7) + s1) >>> 0);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + (SHA256_K.slice(i, i + 1)[0] ?? 0) + getW(i)) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}

// --- Strict PII Redaction ----------------------------------------------------

// VIN: keep WMI (chars 0..3) and model-year code (char 9) + 6-char SHA-256 so
// make/plant/year and same-vehicle correlation stay intact without real VIN.
export function maskVin(vin: string): string {
  const cleaned = vin.trim().toUpperCase();
  if (!cleaned) return '';
  const hash = sha256Hex(`vin:${cleaned}`).slice(0, 6);
  if (cleaned.length === 17 && /^[A-HJ-NPR-Z0-9]{17}$/.test(cleaned)) {
    return `${cleaned.slice(0, 3)}••••••${cleaned.slice(9, 10)} [${hash}]`;
  }
  return `[vin:${hash}]`;
}

export function hashGuid(guid: string): string {
  const cleaned = guid.trim();
  if (!cleaned) return '';
  return `guid:${sha256Hex(`guid:${cleaned}`).slice(0, 8)}`;
}

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw.split('?')[0].split('#')[0];
  }
}

const REDACTED_KEYS = new Set([
  'authorization', 'cookie', 'set-cookie', 'setcookie', 'token', 'accesstoken', 'access_token',
  'refreshtoken', 'refresh_token', 'idtoken', 'id_token', 'tokenid', 'authid',
  'iplanetdirectorypro', 'csrf', 'password', 'secret', 'passcode', 'pin', 'otp',
  'email', 'emailaddress', 'mail', 'phone', 'phonenumber', 'mobile', 'mobilenumber', 'telephone',
  'address', 'street', 'streetaddress', 'addressline1', 'addressline2', 'city', 'postalcode', 'zipcode', 'zip',
  'nickname', 'nick_name', 'firstname', 'lastname', 'fullname', 'customername', 'ownername',
  'licenseplate', 'plate', 'apikey', 'x-api-key', 'x_api_key',
  'imei', 'iccid', 'imsi', 'msisdn', 'deviceid', 'pushnotificationtoken', 'fcmtoken', 'apnstoken',
]);

const GUID_KEYS = new Set([
  'guid', 'x-guid', 'x_guid', 'subscriberguid', 'customerguid', 'ownerguid',
  'extension_tmsguid', 'customerid', 'accountid', 'userid', 'primarydriverguid',
]);

const COORD_KEYS = new Set([
  'latitude', 'longitude', 'lat', 'lon', 'lng', 'parkedlatitude', 'parkedlongitude',
]);

const VIN_KEY_RE = /(?:^|[_-])vin(?:$|[_-])|^vin$/i;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

export function redactText(text: string): string {
  if (!text) return '';
  let out = text;
  // Strip Bearer tokens
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]');
  // Strip JWTs (header.payload.signature)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]');
  // Strip URL credentials & query strings
  out = out.replace(/https?:\/\/[^\s"'<>]+/g, (match) => redactUrl(match));
  // Strip email addresses (including partially masked ones like j***@example.com)
  out = out.replace(/[A-Za-z0-9._%*+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]');
  // Strip phone numbers (10-15 digits with optional +, spaces, dashes, parens, or masked *)
  out = out.replace(/(?:\+?\d[\d\s().-]{8,}\d|\*{2,}[\s.-]*\*{2,}[\s.-]*\d{2,4})/g, (m) => {
    // Do not scrub ISO timestamps like 2026-12-14T20:30:00Z or pure epoch ms
    if (/^\d{4}-\d{2}-\d{2}/.test(m)) return m;
    if (/^\d{10,13}$/.test(m.trim())) return m;
    return '[redacted-phone]';
  });
  // Mask 17-character VINs (requires at least one letter and one digit so pure hex/words don't false-positive)
  out = out.replace(/\b([A-HJ-NPR-Z0-9]{17})\b/g, (m) => {
    if (/[A-HJ-NPR-Z]/.test(m) && /\d/.test(m) && !/^[0-9A-F]{17}$/.test(m)) {
      return maskVin(m);
    }
    return m;
  });
  return out;
}

export function redactValue(value: unknown, keyHint = '', depth = 0): unknown {
  const norm = normalizeKey(keyHint);
  const compact = norm.replace(/[_-]/g, '');

  if (keyHint) {
    if (COORD_KEYS.has(compact)) {
      const n = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN;
      return Number.isFinite(n) && n !== 0 ? '[redacted-coord:present]' : '[redacted-coord:zero]';
    }
    if (VIN_KEY_RE.test(keyHint)) {
      return typeof value === 'string' && value.trim() ? maskVin(value) : '';
    }
    if (GUID_KEYS.has(norm) || GUID_KEYS.has(compact)) {
      return typeof value === 'string' && value.trim() ? hashGuid(value) : '';
    }
    if (REDACTED_KEYS.has(norm) || REDACTED_KEYS.has(compact)) {
      return value === null || value === undefined || value === '' ? '' : '[redacted]';
    }
    // Keep image URL origin + path (vehicle hero renders are public CDN paths) but strip query params
    if ((compact === 'image' || compact === 'imageurl' || compact === 'iconurl') && typeof value === 'string') {
      return redactUrl(value);
    }
  }

  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const scrubbed = redactText(value);
    return scrubbed.length > 2000 ? `${scrubbed.slice(0, 2000)}…[truncated:${scrubbed.length}]` : scrubbed;
  }
  if (depth >= 8) return '[max-depth]';

  if (Array.isArray(value)) {
    const cap = 50;
    const items = value.slice(0, cap).map((item) => redactValue(item, '', depth + 1));
    if (value.length > cap) {
      items.push(`[+${value.length - cap} more items]`);
    }
    return items;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const pairs: [string, unknown][] = entries.slice(0, 80).map(([k, v]) => [k, redactValue(v, k, depth + 1)]);
    if (entries.length > 80) {
      pairs.push(['_truncatedKeys', entries.length - 80]);
    }
    return Object.fromEntries(pairs);
  }

  return String(value);
}

// ForgeRock sign-in nodes contain `authId` (JWT), `tokenId` (SSO token), and
// user-entered callback inputs. Keep only callback types, output prompts, and
// sanitized choice labels so unexpected auth steps are 100% diagnosable with
// zero credential leakage.
export function redactAuthNode(node: unknown): Record<string, unknown> {
  const rec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const n = rec(node);
  const callbacks = arr(n.callbacks).map((rawCb) => {
    const cb = rec(rawCb);
    const outputs = arr(cb.output).map((rawOut) => {
      const o = rec(rawOut);
      const name = typeof o.name === 'string' ? o.name : '';
      const val = Array.isArray(o.value)
        ? o.value.map((x) => (typeof x === 'string' ? redactText(x) : redactValue(x)))
        : typeof o.value === 'string'
          ? redactText(o.value)
          : redactValue(o.value);
      return { name, value: val };
    });
    const inputs = arr(cb.input).map((rawIn) => {
      const i = rec(rawIn);
      return {
        name: typeof i.name === 'string' ? i.name : '',
        hasValue: i.value !== undefined && i.value !== null && i.value !== '',
      };
    });
    return {
      type: typeof cb.type === 'string' ? cb.type : '',
      output: outputs,
      input: inputs,
    };
  });
  return {
    hasAuthId: typeof n.authId === 'string' && n.authId.length > 0,
    hasTokenId: typeof n.tokenId === 'string' && n.tokenId.length > 0,
    stage: typeof n.stage === 'string' ? n.stage : undefined,
    header: typeof n.header === 'string' ? redactText(n.header) : undefined,
    code: n.code,
    reason: typeof n.reason === 'string' ? redactText(n.reason) : undefined,
    message: typeof n.message === 'string' ? redactText(n.message) : undefined,
    callbacks,
  };
}

// --- Payload sizing & report assembly ----------------------------------------

const MAX_FIELD_BYTES = 28500; // safely under Snapback 6's 32 KiB per-text-field cap

export function boundedJson(value: unknown, maxBytes = MAX_FIELD_BYTES): string {
  const raw = JSON.stringify(value);
  if (utf8ByteLength(raw) <= maxBytes) return raw;
  // Truncate cleanly with a JSON wrapper so server-side JSON.parse always succeeds
  const budget = Math.max(256, maxBytes - 120);
  let slice = raw.slice(0, budget);
  while (utf8ByteLength(slice) > budget && slice.length > 0) {
    slice = slice.slice(0, Math.floor(slice.length * 0.9));
  }
  return JSON.stringify({
    truncated: true,
    originalBytes: utf8ByteLength(raw),
    preview: slice,
  });
}

export function boundedTraceJson(
  trace: DiagnosticTraceEntry[],
  sessionEvents: { at: number; kind: string; detail: string }[],
  maxBytes = MAX_FIELD_BYTES,
): string {
  let t = trace.slice(0, 120);
  let s = sessionEvents.slice(0, 80);
  for (let pass = 0; pass < 8; pass++) {
    const json = JSON.stringify({ trace: t, session: s });
    if (utf8ByteLength(json) <= maxBytes) return json;
    t = t.slice(0, Math.max(10, Math.floor(t.length * 0.65)));
    s = s.slice(0, Math.max(10, Math.floor(s.length * 0.65)));
  }
  return boundedJson({ trace: t.slice(0, 15), session: s.slice(0, 15) }, maxBytes);
}

export function boundedSnapshotsJson(snapshots: EndpointSnapshot[], maxBytes = MAX_FIELD_BYTES): string {
  // Always prioritize snapshots that have a failure payload!
  const sorted = [...snapshots].sort((a, b) => {
    const aFail = a.failAt > 0 || !a.ok ? 1 : 0;
    const bFail = b.failAt > 0 || !b.ok ? 1 : 0;
    if (aFail !== bFail) return bFail - aFail;
    return Math.max(b.at, b.failAt) - Math.max(a.at, a.failAt);
  });
  const full = JSON.stringify(sorted);
  if (utf8ByteLength(full) <= maxBytes) return full;

  // First trim ok payloads on non-failing endpoints while preserving all failPayload bodies
  const trimmed = sorted.map((snap) => ({
    ...snap,
    payload: snap.failPayload !== null && snap.failPayload !== undefined ? '[omitted-for-size]' : snap.payload,
  }));
  if (utf8ByteLength(JSON.stringify(trimmed)) <= maxBytes) return JSON.stringify(trimmed);

  // Next keep failing endpoints verbatim (bounded) and summarize healthy endpoints
  const compact = sorted.map((snap) => {
    const hasFail = snap.failAt > 0 || !snap.ok;
    return {
      endpoint: snap.endpoint,
      ok: snap.ok,
      status: snap.status,
      at: snap.at,
      durationMs: snap.durationMs,
      error: snap.error,
      failAt: snap.failAt,
      failStatus: snap.failStatus,
      failError: snap.failError,
      failPayload: hasFail ? snap.failPayload : undefined,
      payload: hasFail ? undefined : '[ok-omitted-for-size]',
    };
  });
  return boundedJson(compact, maxBytes);
}

export function vehicleSummaryOf(car: DiagnosticContext['car']): string {
  const parts = [car.brand, car.modelYear, car.modelName, car.generation, car.fuelType]
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.join(' ').slice(0, 250) || 'none';
}

export function defaultUserCarOf(car: DiagnosticContext['car']): string {
  if (!car.vin) return '';
  const make = car.brand === 'T' ? 'Toyota' : car.brand === 'L' ? 'Lexus' : car.brand;
  const parts = [car.modelYear, make, car.modelName, car.grade]
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.join(' ').slice(0, 190);
}

export function fingerprintOf(parts: string[]): string {
  return parts
    .map((p) => p.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, ''))
    .filter(Boolean)
    .join(':')
    .slice(0, 155) || 'unknown';
}

export function buildDiagnosticReport(input: {
  id: string;
  deviceId: string;
  trigger: ReportTrigger;
  category: string;
  fingerprint: string;
  userNote?: string;
  userCar?: string;
  errorSummary: string;
  context: DiagnosticContext;
  trace: DiagnosticTraceEntry[];
  sessionEvents: { at: number; kind: string; detail: string }[];
  snapshots: EndpointSnapshot[];
  at: number;
}): BuiltReport {
  const { context } = input;
  const redactedCar = {
    vin: context.car.vin ? maskVin(context.car.vin) : '',
    brand: context.car.brand,
    generation: context.car.generation,
    region: context.car.region,
    asiCode: context.car.asiCode,
    hwType: context.car.hwType,
    modelName: context.car.modelName,
    modelYear: context.car.modelYear,
    description: context.car.description,
    color: context.car.color,
    fuelType: context.car.fuelType,
    grade: context.car.grade,
    modelCode: context.car.modelCode,
    capabilities: context.car.capabilities,
  };
  const meta = {
    schemaVersion: 1,
    capturedAt: input.at,
    capturedIso: new Date(input.at).toISOString(),
    deviceId: input.deviceId,
    trigger: input.trigger,
    category: input.category,
    app: {
      version: context.appVersion,
      exactVersion: context.exactVersion,
      demo: context.demo,
      signedIn: context.signedIn,
      route: context.route,
      warning: context.warning,
      online: context.online,
      visibility: context.visibility,
    },
    device: {
      model: context.deviceModel,
      hardwareId: context.hardwareId,
      osVersion: context.osVersion,
      locale: context.locale,
      timezone: context.timezone,
    },
    garage: {
      carCount: context.carCount,
      car: redactedCar,
    },
    decodedState: redactValue(context.decodedState),
  };

  const note = input.userNote ? redactText(input.userNote.trim()).slice(0, 3900) : '';
  const userCar = input.userCar ? redactText(input.userCar.trim()).slice(0, 195) : defaultUserCarOf(context.car);
  const errorSummary = redactText(input.errorSummary.trim()).slice(0, 950);

  return {
    id: input.id,
    device_id: input.deviceId,
    trigger: input.trigger,
    category: input.category.trim().slice(0, 60) || 'other',
    fingerprint: input.fingerprint.trim().slice(0, 155) || 'unknown',
    user_note: note ? note : null,
    user_car: userCar ? userCar : null,
    vehicle_summary: vehicleSummaryOf(context.car),
    app_version: context.appVersion.trim().slice(0, 60) || 'unknown',
    error_summary: errorSummary,
    meta_json: boundedJson(meta),
    trace_json: boundedTraceJson(
      input.trace.map((e) => ({
        ...e,
        endpoint: redactUrl(e.endpoint),
        detail: redactText(e.detail),
        error: redactText(e.error),
      })),
      input.sessionEvents.map((e) => ({
        at: e.at,
        kind: e.kind,
        detail: redactText(e.detail),
      })),
    ),
    snapshots_json: boundedSnapshotsJson(input.snapshots),
  };
}

export function formatReportPreview(report: BuiltReport): string {
  const safeParse = (s: string) => {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };
  return JSON.stringify(
    {
      device_id: report.device_id,
      trigger: report.trigger,
      category: report.category,
      vehicle_summary: report.vehicle_summary,
      user_car: report.user_car,
      error_summary: report.error_summary,
      meta: safeParse(report.meta_json),
      trace: safeParse(report.trace_json),
      snapshots: safeParse(report.snapshots_json),
    },
    null,
    2,
  );
}
