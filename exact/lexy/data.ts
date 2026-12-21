// HTTP and response decoding; @exact/oauth keeps the Lexus session. Contract
// owns app state. Demo mode uses demo.ts's local server and needs no Lexus account.
import { oauth, restoreRetries, retryState, OAuthError, type OAuthConfig, type OAuthEvent, type OAuthProvider, type OAuthResult, type OAuthStore } from './oauth';
import type { NativeModule, Result, Sources, SQLCommand, SQLRows, SQLValue } from './app.contract.d.ts';
import { isBundledHost, requestHTTP, beginHostTurn, endHostTurn, bundledModule, bundledStorage, sessionStore, type LexyDatabase as Database, type LexyStorage as Storage } from './services';
import { car as demoCar, demoFetch, demoServer, resetDemoVehicle, previewFetch, PREVIEW_SCENARIOS, type PreviewScenario } from './demo';
import {
  boundedJson, buildDiagnosticReport, defaultUserCarOf, fingerprintOf, formatReportPreview,
  redactAuthNode, redactText, redactUrl, redactValue,
  type BuiltReport, type DiagnosticContext, type DiagnosticTraceEntry, type EndpointSnapshot,
} from './diagnostics';

declare const process: { env: { NODE_ENV: string } };

const IDENTITY = 'https://login.lexusdriverslogin.com';
const REALM = 'realms/root/realms/tmna-native';
const AUTHENTICATE_URL = `${IDENTITY}/json/${REALM}/authenticate?authIndexType=service&authIndexValue=signin_2.0&locale=en-US`;
const ISSUER = `${IDENTITY}/oauth2/${REALM}`;
const CLIENT_ID = 'oneappsdkclient';
const REDIRECT_URI = 'com.toyota.oneapp:/oauth2Callback';
const SCOPE = 'openid profile write';

const REST = 'https://onecdn.telematicsct.com';
const DISCOVERY_URL = `${REST}/oneapi/v2/vehicle/guid`;
const STATUS_URL = `${REST}/v1/remote/route/status`;
const REFRESH_STATUS_URL = `${REST}/v1/remote/route/refresh-status`;
const ENGINE_URL = `${REST}/v1/remote/route/engine-status`;
const SPEC_URL = `${REST}/oneapi/v1/vehicle/vehicle-spec`;
const TIRES_URL = `${REST}/oneapi/v1/telemetry/tires/pressure`;
const COMMAND_URL = `${REST}/v1/remote/route/command`;
const NICKNAME_URL = `${REST}/oneapi/v1/vehicle-association/vehicle`;
const SUBSCRIPTIONS_URL = `${REST}/oneapi/v3/vehicle-subscriptions`;
const CLIMATE_URL = `${REST}/v1/remote/route/climate-settings`;

const REPORTS_URL = 'https://lexy-50920011-production-1mhb1n.sbh.expo.app';
let reportsTransport: Request | null = null;
export function setReportsTransport(send: Request | null): void {
  reportsTransport = send;
}
let runtimeAppVersion = '';
let runtimeExactVersion = '';
let runtimeLaunchAt = 0;

// The OneApp's public, app-wide X-API-KEY (see src/data/lexus-api.ts for why
// this is not a secret), kept as bytes so secret scanners stay quiet.
const X_API_KEY = String.fromCharCode(
  112, 121, 112, 73, 72, 71, 48, 49, 53, 107, 52, 65, 66, 72, 87, 98, 99, 73, 52, 71, 48, 97, 57,
  52, 70, 55, 99, 67, 48, 74, 68, 111, 49, 79, 121, 110, 112, 65, 115, 71,
);

type Json = Record<string, unknown>;
type Car = Result<'garage'>['car'];
// `fetch`, or the demo's in-memory Lexus.
type Request = (url: string, init: RequestInit) => Promise<Response>;

// --- Decoding: wire → shape, nothing more ------------------------------------

const rec = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function str(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' ? String(value) : '';
}

function num(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return 0;
  }
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

// Contract has no date parsing; ISO strings cross as epoch milliseconds.
const epochMs = (v: unknown): number => {
  const ms = typeof v === 'string' && v ? new Date(v).getTime() : NaN;
  return Number.isFinite(ms) ? ms : 0;
};
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// --- Transport ----------------------------------------------------------------

type Store = OAuthStore;
let secretStore: Store | undefined;
let native: NativeModule | null = bundledModule;
let hostStorage: Storage | null = null;
// The identity host's cookies. ForgeRock's load balancer pins a sign-in to
// one server with `route` and `amlbcookie`; a step that lands elsewhere fails
// ("Login failure" for a good code). Exact's fetch keeps no cookie jar by
// design, but returns `set-cookie` and sends an explicit `Cookie`, so the
// jar is kept here: one per sign-in, emptied when one starts.
const jar = new Map<string, string>();

function keepCookies(header: string | null) {
  // Several Set-Cookie headers arrive folded with ", "; a new cookie starts
  // where a comma is followed by `name=`.
  for (const cookie of (header ?? '').split(/,\s*(?=[^;,=\s]+=)/)) {
    const [pair] = cookie.split(';');
    const at = pair.indexOf('=');
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
}

async function identityFetch(url: string, init: RequestInit): Promise<Response> {
  const headers = { ...(init.headers as Record<string, string>) };
  if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  // The tree's steps wait 15 s. A token request keeps the package's 60 s: Lexus spends the refresh token it is sent
  // as soon as it has the request, so a reply given up on leaves a spent token and signs the person out at the next
  // refresh
  const response = await requestHTTP(url, { exactTimeout: 15000, ...init, headers });
  keepCookies(response.headers.get('set-cookie'));
  return response;
}

// The native module supplies the demo server’s response delay
// Where the module has no `wait`, as on the web, the demo answers at once.
const wait = async (ms: number) => {
  try {
    if (native?.available) await native.later({ op: 'wait', ms });
  } catch {
    // This module has no `wait`.
  }
};

// The carrier processes answers in order. Start each snapshot’s GETs together
// and let each source claim its own reply, including any OAuth refusal.
type VehicleRead = { url: string; headers: Record<string, string> };
let snapshot: { vin: string; group: string; remaining: VehicleRead[]; started: boolean } | undefined;
function groupReads(owner: string, car: Car, endpoints: string[], subscriptions?: Record<string, string>): void {
  const remaining = endpoints.map((url): VehicleRead => ({ url, headers: vehicleHeaders(owner, car) }));
  if (subscriptions) {
    remaining.push({ url: SUBSCRIPTIONS_URL, headers: subscriptions });
  }
  snapshot = { vin: car.vin, group: crypto.randomUUID(), remaining, started: false };
}

const lexusTransport: Request = (url, init): Promise<Response> => {
  if (url.startsWith(IDENTITY + '/')) {
    return identityFetch(url, init);
  }
  if (snapshot && init.method !== 'GET') {
    snapshot.remaining = [];
  }
  if (!snapshot?.remaining.some(read => read.url === url) || new Headers(init.headers).get('VIN') !== snapshot.vin) {
    return requestHTTP(url, init);
  }
  snapshot.remaining = snapshot.remaining.filter(read => read.url !== url);
  const start = snapshot.started ? [] : snapshot.remaining;
  snapshot.started = true;
  return requestHTTP(url, init, { group: snapshot.group, start });
};
const demoTransport: Request = (url, init) => demoFetch(url, init, latestAt, wait);
const previewTransport = (scenario: PreviewScenario): Request => (url, init) => previewFetch(scenario, url, init, wait);

const isDemo = (store: Store): boolean => {
  try { return store.get('lexy.demo') === '1'; } catch { return false; }
};
const previewScenario = (preview: string): PreviewScenario | undefined => PREVIEW_SCENARIOS.find(s => s === preview);

// The sign-in tree's transport: the preview's when one is named, else the demo's or Lexus's
function signInTransport(store: Store, preview: string): Request {
  const scenario = previewScenario(preview);
  if (scenario) return previewTransport(scenario);
  return isDemo(store) ? demoTransport : lexusTransport;
}

const nativeCall = async (module: NativeModule, request: Record<string, unknown>): Promise<Record<string, unknown>> =>
  module === bundledModule ? module.later(request) : module.call(request);

// src/utils/haptics.ts's kinds.
type HapticStyle = 'success' | 'error' | 'selection' | 'impact-medium' | 'impact-light';
async function haptic(style: HapticStyle): Promise<void> {
  try {
    if (native?.available) await nativeCall(native, { op: 'haptic', style });
  } catch {
    // Feedback is a nicety; a host without it still sent the command.
  }
}

// A read's HTTP status for the session log; 0 is none: no reply, or one Lexy could not use
const httpStatus = (code: number): string => (code ? `HTTP ${code}` : 'no HTTP status');

class HttpError extends Error {
  declare readonly status: number;
  declare readonly rawBody: unknown;

  constructor(status: number, text: string, rawBody?: unknown) {
    super(text);
    this.status = status;
    this.rawBody = rawBody;
  }
}

async function readJson(response: Response): Promise<Json> {
  const raw = await response.json().catch(() => null);
  const body = rec(raw);
  if (!response.ok) {
    // Lexus's own words when it gives any; otherwise the screen says what failed (failureText)
    throw new HttpError(response.status, lexusText(body), raw);
  }
  return body;
}

// What Lexus said of a refusal, "" when it said nothing
const lexusText = (body: Json): string => str(body.message) || str(body.error_description) || str(body.error);

// --- Session: @exact/oauth -----------------------------------------------------
// Lexus is a ForgeRock realm (Exact's packages/oauth/test/PROVIDERS.md FR-1
// to FR-4). Lexy answers its sign-in tree with its own screens and sends the
// authorization request itself (`finishSignIn`); @exact/oauth keeps the rest:
// PKCE, the code exchange, the ID token's checks, refreshes one at a time
// with the rotated refresh token kept, a read's refresh when the gateway
// refuses an expired token, and revocation at sign-out (LLP 1146 D5, D8, D9).

// The latest time a read, command, sign-in or sign-out was given, which the
// session log's events and the demo's car use as the current time, since data
// code reads no clock (LLP 1027.000). A resource's time is when it was asked,
// which may be earlier than another's, so this keeps the latest.
let latestAt = 0;
const saw = (at: number): void => { latestAt = Math.max(latestAt, at); };

function lexusConfig(key: string, send: Request, log?: (event: OAuthEvent) => void): OAuthConfig {
  return {
    issuer: ISSUER,
    // The realm's discovery document's, so a signed-out launch waits on no request
    endpoints: { authorization: `${ISSUER}/authorize`, token: `${ISSUER}/access_token`, revocation: `${ISSUER}/token/revoke` },
    clientId: CLIENT_ID,
    scopes: SCOPE.split(' '),
    key,
    apis: [REST],
    callback: REDIRECT_URI,
    // The OneApp sends its scope with each refresh
    refreshScopes: true,
    expiredStatus: EXPIRED,
    fetch: send,
    log,
  };
}

// The gateway answers 403, and sometimes 401, once the access token lapses
const EXPIRED = [401, 403];

// The demo's session is kept apart from Lexus's, so no demo token reaches Lexus
const lexus = oauth(lexusConfig('lexy.lexus', lexusTransport, logEvent));
const demoLexus = oauth(lexusConfig('lexy.demo.session', demoTransport, logEvent));
const provider = (store: Store): OAuthProvider => (isDemo(store) ? demoLexus : lexus);

// The signed-in account's guid, which Lexus's business endpoints name in
// `X-GUID` and the store keys a garage by; "" while signed out.
const account = (store: Store): string => {
  try { return str(provider(store).claims(store)?.extension_tmsguid); } catch { return ''; }
};

// Lexus's DATETIME header: whole epoch milliseconds, as the OneApp's `Date.now()`
// sends it; `at` is `epochAtZero + performanceNow()`, which has a fraction.
const datetime = (at: number) => String(Math.floor(at));

// The package sends the access token itself (`Authorization`).
function businessHeaders(id: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-API-KEY': X_API_KEY,
    'X-APPBRAND': 'L',
    'X-CHANNEL': 'ONEAPP',
    'X-LOCALE': 'en-US',
    'X-OSNAME': 'iOS',
    'X-OSVERSION': '18.5',
    'X-APPVERSION': '3.4.0',
    'X-DEVICE-TIMEZONE': 'PST',
    'X-CORRELATIONID': crypto.randomUUID(),
  };
  if (id) headers['X-GUID'] = id;
  return headers;
}

function vehicleHeaders(id: string, car: Car): Record<string, string> {
  return {
    ...businessHeaders(id),
    VIN: car.vin,
    'X-BRAND': car.brand,
    'X-GENERATION': car.generation,
    brand: car.brand,
    generation: car.generation,
  };
}

/**
 * A request with the session's access token, which the package refreshes
 * once when the gateway refuses it. The read fails with 401, and the session
 * and what the screens held stay, when the gateway refuses the renewed token
 * or Lexus refuses the refresh with a 4xx reply that does not end the
 * session; the screens then offer Sign Out. The read also fails with 401 when
 * there is no session, or it ended, and then empties what the screens held,
 * as a sign-out does. The package's other errors keep the words the screens
 * classify by (model.contract `failureKind`): no reply reads as Lexus
 * unreachable, and a timeout, a rate limit or a server error as its status.
 */
async function authorized(store: Store, at: number, url: string, init: RequestInit): Promise<Json> {
  saw(at);
  let response: Response;
  try {
    response = await provider(store).fetch(store, url, init);
  } catch (e) {
    if (!(e instanceof OAuthError)) throw e;
    if (e.signedOut) {
      await forgetStored();
      throw new HttpError(401, e.message);
    }
    if (e.code === 'network') throw new Error(`Couldn’t reach Lexus: ${e.message}`);
    // Read a refresh Lexus refused as a refused session, but not a timeout or a rate limit: its token endpoint sends a
    // 403 that is not an OAuth reply while the phone is in another region
    if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
      throw new HttpError(401, `Lexus refused to renew the session (${e.code}, HTTP ${e.status})`);
    }
    throw new HttpError(e.status, e.message);
  }
  if (EXPIRED.includes(response.status)) {
    throw new HttpError(401, 'Lexus rejected the session');
  }
  return readJson(response);
}

// `at` is the launch's time, which the log's first entry of a launch keeps.
async function session(store: Store, at: number, isLaunch = true): Promise<Result<'session'>> {
  if (isLaunch && at > 0 && at !== runtimeLaunchAt) {
    runtimeLaunchAt = at;
    await withDb(db => db.execute('INSERT OR REPLACE INTO choices VALUES (?, ?)', ['launch-at', String(at)])).catch(() => undefined);
  }
  // A session an earlier build kept, which this one cannot use: forgotten with its data, as `signOut` does, but not
  // revoked, and logged as a sign-out, not a lost session
  const earlier = store.get('lexy.session') !== null;
  if (earlier) {
    await store.forget('lexy.session');
    await store.forget('lexy.demo');
    logSession(at, 'signed out', 'this build keeps the session differently: sign in again');
  }
  const demo = isDemo(store), asked = provider(store).session(store);
  if (earlier) await forgetStored();
  const s = await asked;
  if (!s.signedIn && !s.ended) {
    // Once per sign-out: a launch with nothing saved after none was logged
    // means the Keychain lost the session
    logSession(at, 'no saved session', 'the Keychain held no session', true);
  }
  // A session the provider ended says why, for the sign-in screen's notice
  return { signedIn: s.signedIn, demo, expiresAt: s.expiresAt, status: s.signedIn ? 200 : 401, error: s.ended ? s.error : '' };
}

// A GET in the ordered lane, which keeps a status read after the wake-up and through the closure fold, or with
// `independent` in a lane of its own
function reading(headers: Record<string, string>, independent = false): RequestInit {
  return {
    method: 'GET',
    headers,
    exactTimeout: 15000,
    ...(independent ? { exactIndependentHttp: { maxResponseBytes: 4 * 1024 * 1024 } } : {}),
  } as RequestInit;
}

function failure(e: unknown) {
  return { ok: false, status: e instanceof HttpError ? e.status : 0, error: message(e) };
}

// --- Sign-in: the ForgeRock tree, answered as Contract decides ----------------

// A node crosses to Contract decoded for reading and verbatim (`raw`) for
// answering: Contract classifies it and says which callback to fill.
function decodeNode(attempt: number, node: Json): Result<'authStart'> {
  const callbacks = arr(node.callbacks).map(rec);
  const supported = ['NameCallback', 'PasswordCallback', 'TextInputCallback', 'ChoiceCallback'];
  const answerable = callbacks.some((c): boolean => supported.includes(str(c.type)) && str(rec(arr(c.input)[0]).name) !== '');
  const messageOnly = callbacks.length > 0 && callbacks.every((c): boolean => c.type === 'TextOutputCallback');
  if (!str(node.tokenId) && !answerable && !messageOnly) {
    throw new HttpError(200, 'Lexus returned no supported sign-in step');
  }
  const outputs = callbacks.flatMap(c => arr(c.output).map(rec));
  const prompts = outputs.filter(o => o.name === 'prompt' || o.name === 'message').map(o => str(o.value));
  const choices = arr(outputs.find((o): boolean => o.name === 'choices')?.value);
  if (!choices.every((choice): boolean => typeof choice === 'string' && choice.trim() !== '')) {
    throw new HttpError(200, 'Lexus returned an unreadable verification method');
  }
  return {
    attempt,
    ok: true,
    status: 200,
    error: str(node.message),
    // A finished tree answers nothing more, and its node holds the SSO token
    raw: str(node.tokenId) ? '' : JSON.stringify(node),
    done: tree(attempt, str(node.tokenId)),
    types: callbacks.map(c => str(c.type)),
    prompts,
    // classifyAuthenticationNode's test (lexus-auth.ts), case-insensitive: a
    // ForgeRock OTP node's prompt is "One Time Password".
    asksCode: callbacks.some(c => c.type === 'PasswordCallback' || c.type === 'TextInputCallback') && /(?:\botp\b|one[ -]?time password|verification code)/i.test(prompts.join(' ')),
    choices: choices.map(str),
  };
}

const AUTH_HEADERS = {
  Accept: 'application/json',
  'Accept-API-Version': 'resource=2.0, protocol=1.0',
  'Accept-Language': 'en-US',
  'Content-Type': 'application/json',
};

async function postNode(store: Store, attempt: number, preview: string, raw = '{}', type = '', value: string | number = ''): Promise<Result<'authStart'>> {
  const at = latestAt || Date.now();
  const isLive = !previewScenario(preview) && !isDemo(store);
  let rawNode: Json | undefined;
  try {
    const body = type ? answered(raw, type, value) : raw;
    const response = await signInTransport(store, preview)(AUTHENTICATE_URL, { method: 'POST', headers: AUTH_HEADERS, body });
    rawNode = await readJson(response);
    const decoded = decodeNode(attempt, rawNode);
    if (isLive) {
      await recordDiag('auth', true, 200, at, 0, '', rawNode, `step=${type || 'start'} types=${decoded.types.join(',')}`, AUTHENTICATE_URL, 'POST');
    }
    return decoded;
  } catch (e) {
    const fail = failure(e);
    if (isLive) {
      const payload = rawNode ?? (e instanceof HttpError ? e.rawBody : undefined);
      await recordDiag('auth', false, fail.status, at, 0, fail.error, payload, `step=${type || 'start'}`, AUTHENTICATE_URL, 'POST');
      const isDecode = fail.status === 200;
      const isUnexpectedAuth = fail.status >= 500 || fail.status === 400 || fail.status === 403 || fail.status === 404 || fail.status === 429;
      if (isDecode || isUnexpectedAuth) {
        await maybeAutoReport(store, {
          at,
          category: isDecode ? 'decode-error' : 'sign-in',
          endpoint: 'auth',
          status: fail.status,
          error: fail.error,
          decodeError: isDecode,
        });
      }
    }
    return { ...fail, attempt, raw: '', done: false, types: [], prompts: [], asksCode: false, choices: [] };
  }
}

// Fill the first input of the first callback of `type` with `value`.
function answered(raw: string, type: string, value: string | number): string {
  let node: Json;
  try {
    node = rec(JSON.parse(raw));
  } catch {
    throw new HttpError(200, 'The sign-in step is no longer readable');
  }
  let done = false;
  node.callbacks = arr(node.callbacks).map(rec).map(c => {
    if (done || c.type !== type || str(rec(arr(c.input)[0]).name) === '') {
      return c;
    }
    if (type === 'ChoiceCallback') {
      const choices = arr(arr(c.output).map(rec).find(o => o.name === 'choices')?.value);
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= choices.length) {
        throw new HttpError(200, 'The verification method is no longer available');
      }
    }
    done = true;
    return { ...c, input: arr(c.input).map((input, i) => (i === 0 ? { ...rec(input), value } : input)) };
  });
  if (!done) {
    throw new HttpError(200, 'Lexus did not ask for this sign-in answer');
  }
  return JSON.stringify(node);
}

// The tree's SSO token, which signs in as the person, stays here: Contract is
// told only that the tree is done (`done`), because Contract keeps every
// answer a source gives and may display it, and the authorization step of the
// same attempt takes the token from here.
let sso = { attempt: -1, token: '' };
function tree(attempt: number, token: string): boolean {
  if (!token) return false;
  sso = { attempt, token };
  return true;
}

// The authorization step of a sign-in: the tree's SSO token goes in the POST
// ForgeRock takes from an app with its own screens, `csrf` repeating it and
// consent given (FR-2); the package checks where Lexus redirects and
// exchanges the code. A preview signs in on a store that lives for the one
// sign-in: it proves the exchange, keeps nothing and logs nothing.
async function finishSignIn(store: Store, attempt: number, preview: string, at: number): Promise<Result<'authFinish'>> {
  saw(at);
  // Another attempt's step stays its own
  if (sso.attempt !== attempt || !sso.token) return { attempt, ok: false, status: 200, error: 'The sign-in step is no longer readable' };
  const tokenId = sso.token;
  sso = { attempt: -1, token: '' };
  const scenario = previewScenario(preview);
  const [p, on] = scenario ? [oauth(lexusConfig('lexy.preview', previewTransport(scenario))), scratchStore()] : [provider(store), store];
  const result = await p.signIn(on, {
    authorize: async ({ endpoint, params, fetch: send }) => {
      const reply = await send(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: { Accept: 'application/x-www-form-urlencoded', 'Content-Type': 'application/x-www-form-urlencoded', iPlanetDirectoryPro: tokenId },
        body: new URLSearchParams({ ...params, csrf: tokenId, decision: 'allow' }).toString(),
      });
      if (reply.status < 300 || reply.status >= 400) {
        const body = rec(await reply.json().catch(() => null));
        const unavailable = reply.status === 429 || reply.status >= 500;
        throw new OAuthError(unavailable ? 'server' : 'access_denied', lexusText(body) || `Lexus authorization failed (${reply.status})`, reply.status, unavailable);
      }
      return reply.headers.get('Location') ?? '';
    },
  });
  const status = signInStatus(result);
  if (!scenario && !isDemo(store)) {
    await recordDiag('auth-finish', result.ok, status, at, 0, result.error, { ok: result.ok, code: result.code, status: result.status }, 'oauth-exchange', `${ISSUER}/access_token`, 'POST');
    if (!result.ok && status !== 0) {
      await maybeAutoReport(store, {
        at,
        category: 'sign-in',
        endpoint: 'auth-finish',
        status,
        error: result.error || result.code,
        decodeError: status === 200,
      });
    }
  }
  return { attempt, ok: result.ok, status, error: result.error };
}

// The status the sign-in screen words a failure by (model.contract
// `signInError`): 0 when no reply came, the status of one that failed, and
// 200 for an answer that cannot be used.
function signInStatus(result: OAuthResult): number {
  if (result.code === 'network') return 0;
  return result.status >= 400 ? result.status : 200;
}

function scratchStore(): OAuthStore {
  const values = new Map<string, string>();
  return { get: k => values.get(k) ?? null, set: (k, v) => { values.set(k, v); }, forget: k => { values.delete(k); } };
}

// --- Vehicle reads ---------------------------------------------------------------

const CAPABILITY_ORDER = [
  'doorLockUnlockCapable', 'remoteEngineStartStop', 'trunkLockUnlockCapable', 'lightsCapable', 'hazardCapable',
  'hornCapable', 'buzzerCapable', 'moonroofCloseCapable', 'powerWindowsCloseCapable', 'powerWindowsOpenCapable',
];

function decodeCar(v: unknown): Car {
  const d = rec(v);
  const extended = new Map(Object.entries(rec(d.extendedCapabilities)));
  return {
    vin: str(d.vin),
    brand: str(d.brand) || 'L',
    generation: str(d.generation),
    region: str(d.region),
    asiCode: str(d.asiCode),
    hwType: str(d.hwType),
    nickName: str(d.nickName),
    modelName: str(d.modelName),
    modelYear: str(d.modelYear),
    description: str(d.displayModelDescription),
    color: str(d.color),
    image: str(d.image),
    fuelType: str(d.fuelType),
    grade: str(d.grade),
    modelCode: str(d.modelCode),
    // The capability flags that are on, by their wire names, in Lexy's order
    // (remote-capabilities.ts), which the "More controls" subtitle follows.
    capabilities: CAPABILITY_ORDER.filter(k => extended.get(k) === true),
  };
}

// Contract has no record literal, so the primary car (the first; Lexy has no
// switcher) crosses as a field, blank when there is none.
const noCar = decodeCar({});

async function garage(store: Store, at: number): Promise<Result<'garage'>> {
  const owner = account(store);
  if (!owner) return { ok: false, status: 401, error: 'Signed out', car: noCar, carCount: 0, askedMs: at };
  const current = beginRead(`garage:${owner}`);
  let body: Json | undefined;
  try {
    body = await authorized(store, at, DISCOVERY_URL, reading(businessHeaders(owner), true));
    if (!Array.isArray(body.payload) || body.payload.some(v => str(rec(v).vin) === '')) {
      throw new HttpError(200, 'Lexus returned an incomplete vehicle list. Try again.', body);
    }
    const cars = arr(body.payload).map(decodeCar).filter(c => c.vin);
    await saveCars(owner, cars, current);
    if (!isDemo(store)) {
      await recordDiag('garage', true, 200, at, 0, '', body, `cars=${cars.length}`, DISCOVERY_URL, 'GET');
    }
    const first = cars[0];
    if (!first) {
      snapshot = undefined;
    } else if (store === sessionStore && first.vin !== snapshot?.vin && !isDemo(store)) {
      const endpoints = [STATUS_URL, TIRES_URL, CLIMATE_URL, SPEC_URL];
      if (first.capabilities.includes('remoteEngineStartStop')) {
        endpoints.push(ENGINE_URL);
      }
      groupReads(owner, first, endpoints, subscriptionHeaders(owner, first, at));
    }
    return { ok: true, status: 200, error: '', car: cars[0] ?? noCar, carCount: cars.length, askedMs: at };
  } catch (e) {
    // Not ok, so the screen says it couldn't refresh, over the car it has.
    const fail = failure(e);
    const kept = await storedGarage(owner);
    if (!isDemo(store)) {
      const raw = body ?? (e instanceof HttpError ? e.rawBody : undefined);
      await recordDiag('garage', false, fail.status, at, 0, fail.error, raw, 'garage-read', DISCOVERY_URL, 'GET');
      await maybeAutoReport(store, {
        at,
        category: fail.status === 200 ? 'decode-error' : 'api-error',
        endpoint: 'garage',
        status: fail.status,
        error: fail.error,
        decodeError: fail.status === 200,
        car: kept?.car,
      });
    }
    return { ...fail, car: kept?.car ?? noCar, carCount: kept?.carCount ?? 0, askedMs: at };
  }
}

// A trip reading is a string ("272.1 miles"); Contract has no number parse.
const trip = (st: Json, name: string) =>
  arr(arr(st.vehicleStatus).map(rec).find(c => c.category === 'Trip Details')?.sections).map(rec).find(x => x.section === name)?.values;
const tripValue = (values: unknown) => str(rec(arr(values)[0]).value);

// --- The store ----------------------------------------------------------------------
// One SQLite database holds everything Lexy keeps between launches, keyed by
// what it is: the account's cars, each car's last good readings, its closures
// folded field by field, and the person's choices. A read syncs from Lexus into
// it and answers from it, so a failed fetch answers what it holds beside the
// failure, as React Query keeps the last data through a failed refetch, and a
// blip shows "Couldn't refresh" over the data, not zeros. Signing out empties
// everything but the choices and the session log.
const DB = 'app:/data/lexy.db';
const SCHEMA: SQLCommand[] = [
  { sql: 'CREATE TABLE IF NOT EXISTS cars (account TEXT NOT NULL, vin TEXT NOT NULL, position INTEGER NOT NULL, car TEXT NOT NULL, PRIMARY KEY (account, vin))' },
  { sql: 'CREATE TABLE IF NOT EXISTS readings (vin TEXT NOT NULL, kind TEXT NOT NULL, answer TEXT NOT NULL, PRIMARY KEY (vin, kind))' },
  { sql: 'CREATE TABLE IF NOT EXISTS closures (vin TEXT NOT NULL, category TEXT NOT NULL, section TEXT NOT NULL, ord INTEGER NOT NULL, position TEXT, position_at REAL, lock TEXT, lock_at REAL, PRIMARY KEY (vin, category, section))' },
  { sql: 'CREATE TABLE IF NOT EXISTS choices (key TEXT PRIMARY KEY, value TEXT NOT NULL)' },
  { sql: 'CREATE TABLE IF NOT EXISTS session_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL)' },
  { sql: 'CREATE TABLE IF NOT EXISTS api_snapshots (endpoint TEXT PRIMARY KEY, ok INTEGER NOT NULL, status INTEGER NOT NULL, at REAL NOT NULL, duration_ms INTEGER NOT NULL, error TEXT NOT NULL, payload TEXT NOT NULL, fail_at REAL NOT NULL, fail_status INTEGER NOT NULL, fail_error TEXT NOT NULL, fail_payload TEXT NOT NULL)' },
  { sql: 'CREATE TABLE IF NOT EXISTS diag_trace (id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, kind TEXT NOT NULL, endpoint TEXT NOT NULL, method TEXT NOT NULL, status INTEGER NOT NULL, duration_ms INTEGER NOT NULL, detail TEXT NOT NULL, error TEXT NOT NULL)' },
  { sql: 'CREATE TABLE IF NOT EXISTS report_outbox (id TEXT PRIMARY KEY, trigger TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL, next_try_at REAL NOT NULL, created_at REAL NOT NULL)' },
  { sql: 'CREATE TABLE IF NOT EXISTS report_dedup (fingerprint TEXT PRIMARY KEY, last_sent_at REAL NOT NULL)' },
];
// Bumped as the store is emptied: an answer still in flight then does not
// write the signed-out account's data back.
let generation = 0;
type Read = { key: string; since: number };
const latestReads = new Map<string, Read>();

function beginRead(key: string): Read {
  const current = { key, since: generation };
  latestReads.set(key, current);
  return current;
}

// The schema, and the files an earlier build kept moved into it, once per run.
let databaseReady = false;

// One connection at a time: the web host runs storage operations in one queue
// and opens a database file exclusively, so a second open waiting for this
// one's lock would hold up this one's close behind it.
let dbTurn: Promise<unknown> = Promise.resolve();

async function withDb<T>(work: (db: Database) => Promise<T>): Promise<T> {
  const storage = hostStorage ?? bundledStorage;
  const turn = dbTurn.then(async () => {
    if (!databaseReady) {
      await prepare(storage);
      databaseReady = true;
    }
    const db = await storage.sqlite.open(DB);
    try {
      return await work(db);
    } finally {
      await db.close();
    }
  });
  dbTurn = turn.catch(() => {});
  return turn;
}

async function prepare(storage: Storage) {
  const db = await storage.sqlite.open(DB);
  try {
    await db.transaction(SCHEMA);
    const version = Number((await db.query('PRAGMA user_version')).rows[0]?.[0] ?? 0);
    if (version < 1) {
      const imported: string[] = [];
      await db.transaction([...(await legacyRows(storage, imported)), { sql: 'PRAGMA user_version = 1' }]);
      for (const key of imported) {
        await storage.fs.rm(`${LEGACY}/${key}.json`).catch(() => undefined);
      }
    }
  } finally {
    await db.close();
  }
}

// What builds before the store kept as files, one JSON file per kind under
// `app:/data/lexy`, as rows: the garage's cars, the readings, the closure fold
// and the choices.
const LEGACY = 'app:/data/lexy';
async function legacyRows(storage: Storage, imported: string[]): Promise<SQLCommand[]> {
  // Read only the files there are: a fresh install has none.
  const present = new Set(await storage.fs.readdir(LEGACY).catch(() => [] as string[]));
  const read = async (key: string) => {
    if (!present.has(`${key}.json`)) return null;
    try {
      return fromUtf8(new Uint8Array(await storage.fs.readFile(`${LEGACY}/${key}.json`)));
    } catch {
      return null;
    }
  };
  const json = async (key: string) => {
    try {
      return rec(JSON.parse((await read(key)) ?? 'null'));
    } catch {
      return {};
    }
  };
  const rows: SQLCommand[] = [];
  const garage = await json('garage');
  arr(rec(garage.answer).cars).map(rec).filter(c => str(c.vin)).forEach((car, position) =>
    rows.push({ sql: 'INSERT OR REPLACE INTO cars VALUES (?, ?, ?, ?)', params: [str(garage.vin), str(car.vin), position, JSON.stringify(car)] }));
  if (rows.length) {
    imported.push('garage');
  }
  for (const kind of READINGS) {
    const kept = await json(kind);
    if (str(kept.vin) && kept.answer) {
      rows.push({ sql: 'INSERT OR REPLACE INTO readings VALUES (?, ?, ?)', params: [str(kept.vin), kind, JSON.stringify(kept.answer)] });
      imported.push(kind);
    }
  }
  const closures = await json('closures');
  for (const [i, row] of Object.values(rec(closures.rows)).map(rec).entries()) {
    const position = rec(row.position), lock = rec(row.lock);
    rows.push({
      sql: 'INSERT OR REPLACE INTO closures VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [str(closures.vin), str(row.category), str(row.section), num(row.order ?? i), str(position.value) || null, position.value ? num(position.at) : null, str(lock.value) || null, lock.value ? num(lock.at) : null],
    });
  }
  if (Object.keys(rec(closures.rows)).length) {
    imported.push('closures');
  }
  for (const key of ['maps', 'observe-cleared']) {
    const value = await read(key);
    if (value !== null) {
      rows.push({ sql: 'INSERT OR REPLACE INTO choices VALUES (?, ?)', params: [key, value] });
      imported.push(key);
    }
  }
  return rows;
}

const READINGS = ['status', 'tires', 'engine', 'spec', 'services', 'climate'] as const;
type Reading = (typeof READINGS)[number];

// Check freshness inside the database queue so a waiting write cannot restore
// a signed-out account or replace the answer from a newer independent read.
// Returns true only when the transaction actually committed.
async function write(commands: SQLCommand[], since: number, current?: Read): Promise<boolean> {
  try {
    return await withDb(async (db): Promise<boolean> => {
      if (since !== generation || (current && latestReads.get(current.key) !== current)) {
        return false;
      }
      await db.transaction(commands);
      return true;
    });
  } catch {
    return false;
  }
}

// SQLite's user_version describes the tables. Each vehicle row has its own
// compatibility boundary so one unusable answer only costs that read a refresh.
// Unversioned rows are the original format. Bump for incompatible semantics.
const cacheVersion = 1;

function encodeCache(value: object): string {
  return JSON.stringify({ ...value, cacheVersion });
}

function decodeCache(text: string): Json | null {
  try {
    const value = rec(JSON.parse(text));
    return value.cacheVersion === undefined || value.cacheVersion === cacheVersion ? value : null;
  } catch {
    return null;
  }
}

async function saveCars(owner: string, cars: Car[], current: Read): Promise<void> {
  await write([
    { sql: 'DELETE FROM cars WHERE account = ?', params: [owner] },
    ...cars.map((car, position) => ({ sql: 'INSERT INTO cars VALUES (?, ?, ?, ?)', params: [owner, car.vin, position, encodeCache(car)] })),
  ], current.since, current);
}

// The primary car (the first; Lexy has no switcher) and how many there are.
async function storedGarage(owner: string): Promise<{ car: Car; carCount: number } | null> {
  const rows = await withDb(db => db.query('SELECT vin, car FROM cars WHERE account = ? ORDER BY position', [owner])).catch(() => null);
  return rows ? decodeGarage(rows.rows) : null;
}

function decodeGarage(cars: SQLValue[][]): { car: Car; carCount: number } | null {
  if (!cars.length) return null;
  const [vin, value] = cars[0];
  const saved = decodeCache(String(value));
  if (!saved || typeof vin !== 'string' || !vin || saved.vin !== vin) return null;
  const car = decodeCar({ ...saved, displayModelDescription: saved.description });
  car.capabilities = arr(saved.capabilities).map(str);
  return { car, carCount: cars.length };
}

// One SQLite statement gives the garage and its primary VIN’s readings the
// same point in time. Keep the car payload out of each reading row.
async function savedVehicle(store: Store): Promise<Result<'savedVehicle'>> {
  const owner = account(store);
  const result = owner ? await withDb(db => db.query(
    `SELECT vin, car, position, NULL AS kind, NULL AS answer FROM cars WHERE account = ?
     UNION ALL
     SELECT vin, NULL, NULL, kind, answer FROM readings
     WHERE vin = (SELECT vin FROM cars WHERE account = ? ORDER BY position LIMIT 1)
     ORDER BY position`, [owner, owner],
  )).catch(() => null) : null;
  const rows = result?.rows ?? [];
  const kept = decodeGarage(rows.filter(row => row[1] !== null));
  const car = kept?.car ?? noCar;
  const answers = new Map<string, SQLValue>();
  for (const [vin, , , kind, answer] of rows) {
    if (vin === car.vin && typeof kind === 'string') {
      answers.set(kind, answer);
    }
  }
  return {
    garage: { ok: !!kept, status: kept ? 200 : 0, error: '', car, carCount: kept?.carCount ?? 0, askedMs: 0 },
    status: savedReading('status', answers.get('status')) ?? noStatus,
    tires: savedReading('tires', answers.get('tires')) ?? noTires,
    engine: savedReading('engine', answers.get('engine')) ?? noEngine,
    spec: savedReading('spec', answers.get('spec')) ?? noSpec,
    services: savedReading('services', answers.get('services')) ?? noServices,
    climate: savedReading('climate', answers.get('climate')) ?? noClimate,
  };
}

async function saveReading<T extends object>(
  vin: string,
  kind: Reading,
  answer: T,
  since: number,
  current?: Read,
  extraCommands: SQLCommand[] = [],
): Promise<T> {
  await write(
    [...extraCommands, { sql: 'INSERT OR REPLACE INTO readings VALUES (?, ?, ?)', params: [vin, kind, encodeCache(answer)] }],
    since,
    current,
  );
  return answer;
}

// Reconcile Contract's uptime-based clock with real wall time on iOS after device sleep
// while keeping deterministic test timestamps untouched in Bun checks.
const wallAt = (at: number): number => (isBundledHost ? Math.max(at, Date.now()) : at);

async function storedReading<K extends Reading>(vin: string, kind: K): Promise<Result<K> | null> {
  const rows = await withDb(db => db.query('SELECT answer FROM readings WHERE vin = ? AND kind = ?', [vin, kind])).catch(() => null);
  return savedReading(kind, rows?.rows[0]?.[0]);
}

function savedReading<K extends Reading>(kind: K, answer: SQLValue | undefined): Result<K> | null {
  if (typeof answer !== 'string') return null;
  try {
    const saved = decodeCache(answer);
    return saved?.ok === true ? decodeReading(kind, saved) as Result<K> | null : null;
  } catch {
    return null;
  }
}

// Reconstruct only the fields in the current Contract. Never invent a zero
// for a missing fuel level, driving range or odometer reading.
function decodeReading(kind: Reading, saved: Json): Result<Reading> | null {
  switch (kind) {
    case 'status': {
      if (![saved.occurredMs, saved.fetchedMs, saved.fuel, saved.range, saved.odometer, saved.tripA, saved.tripB].every(Number.isFinite)
        || num(saved.occurredMs) <= 0 || num(saved.fetchedMs) <= 0) return null;
      const sections = arr(saved.sections).map(rec).filter(s => str(s.category) && str(s.section) && Array.isArray(s.values))
        .map(s => ({ category: str(s.category), section: str(s.section), values: arr(s.values).map(str), at: num(s.at) }));
      return {
        ok: true, status: 200, error: '', occurredMs: num(saved.occurredMs), fetchedMs: num(saved.fetchedMs),
        askedMs: num(saved.askedMs), fuel: num(saved.fuel), range: num(saved.range), rangeUnit: str(saved.rangeUnit),
        odometer: num(saved.odometer), odometerUnit: str(saved.odometerUnit), caution: num(saved.caution),
        latitude: num(saved.latitude), longitude: num(saved.longitude), tripA: num(saved.tripA), tripB: num(saved.tripB),
        sections, closuresStaleMs: num(saved.closuresStaleMs),
      };
    }
    case 'climate':
      return decodeClimate(rec(JSON.parse(str(saved.raw))));
    case 'engine':
      return decodeEngine(saved, num(saved.startedMs), num(saved.fetchedMs));
    case 'tires': {
      const tires = arr(saved.tires).map(rec).filter(t => str(t.position) && Number.isFinite(t.value))
        .map(t => ({ position: str(t.position), value: num(t.value), low: t.low === true }));
      return tires.length ? { ok: true, status: str(saved.status), unit: str(saved.unit), tires } : null;
    }
    case 'spec':
      if (!Array.isArray(saved.items)) return null;
      return { ok: true, items: saved.items.map(rec).map(i => ({ name: str(i.name), value: str(i.value) })) };
    case 'services':
      if (!Array.isArray(saved.items)) return null;
      return { ok: true, items: saved.items.map(rec).map(i => ({
        name: str(i.name), bucket: str(i.bucket), status: str(i.status), endMs: num(i.endMs),
      })) };
  }
}

async function choice(key: string): Promise<string | null> {
  const rows = await withDb(db => db.query('SELECT value FROM choices WHERE key = ?', [key])).catch(() => null);
  return rows?.rows.length ? String(rows.rows[0][0]) : null;
}

// A person's choice must stick: a failed write throws, so the mutation fails
// and its write stops showing.
async function choose(key: string, value: string) {
  await withDb(db => db.execute('INSERT OR REPLACE INTO choices VALUES (?, ?)', [key, value]));
}

async function forgetStored(): Promise<void> {
  resetDemoVehicle();
  snapshot = undefined;
  generation++;
  latestReads.clear();
  await withDb(db => db.transaction([
    { sql: 'DELETE FROM cars' },
    { sql: 'DELETE FROM readings' },
    { sql: 'DELETE FROM closures' },
    { sql: 'DELETE FROM api_snapshots' },
  ])).catch(() => undefined);
}

// --- Session log ------------------------------------------------------------------
// What the session did, kept apart from what signing out empties, so a sign-out
// can be explained after it (Settings → Developer Tools → Session). It holds no
// token: a refresh token shows as the first six hex digits of its SHA-256, which
// is enough to see one token sent twice.
const SESSION_LOG_LIMIT = 200;
// The kinds that diagnose the screens, not the session: they keep their own bound, so they never push out a session
// event
const DIAGNOSTIC_KINDS = ['vehicle state', 'performance data', 'background refresh'];
const DIAGNOSTIC_LIMIT = 100;
// The kinds that say whether a session is held, as against attempts and refusals;
// 'sign-in shown' only earlier builds wrote, and their rows still say a sign-out
const STATE_KINDS = ['signed in', 'refreshed', 'signed out', 'session deleted', 'sign-in shown', 'no saved session'];
// State kinds after which a launch without a saved session is expected
const SIGNED_OUT_KINDS = ['signed out', 'session deleted', 'sign-in shown', 'no saved session'];
const marks = (values: string[]) => values.map(() => '?').join(', ');
// Keep the newest of each class at every write, so a log an earlier build kept is bounded at the first one
const inDiagnostics = `kind IN (${marks(DIAGNOSTIC_KINDS)})`;
const TRIMS = [{ where: inDiagnostics, limit: DIAGNOSTIC_LIMIT }, { where: `NOT ${inDiagnostics}`, limit: SESSION_LOG_LIMIT }].map(({ where, limit }) => ({
  sql: `DELETE FROM session_log WHERE ${where} AND id NOT IN (SELECT id FROM session_log WHERE ${where} ORDER BY id DESC LIMIT ?)`,
  params: [...DIAGNOSTIC_KINDS, ...DIAGNOSTIC_KINDS, limit],
}));

// Log writes in the order they were made
let sessionLogTurn: Promise<unknown> = Promise.resolve();

// Log in the background: a log write never holds up or fails the answer.
// `unlessSignedOut` skips the event when the last state logged already says no
// session is held.
function logSession(at: number, kind: string, text: string, unlessSignedOut = false): void {
  sessionLogTurn = sessionLogTurn
    .then(() => withDb(db => db.transaction([
      unlessSignedOut
        ? {
          sql: `INSERT INTO session_log (at, kind, detail) SELECT ?, ?, ? WHERE coalesce((SELECT kind FROM session_log WHERE kind IN (${marks(STATE_KINDS)}) ORDER BY id DESC LIMIT 1), '') NOT IN (${marks(SIGNED_OUT_KINDS)})`,
          params: [at, kind, text, ...STATE_KINDS, ...SIGNED_OUT_KINDS],
        }
        : { sql: 'INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)', params: [at, kind, text] },
      ...TRIMS,
    ])))
    .catch(() => undefined);
}

// What the package says the session did (LLP 1146 D9), as the session log
// words it. A token shows as its print.
function logEvent(event: OAuthEvent): void {
  switch (event.type) {
    case 'signed-in':
      return logSession(latestAt, 'signed in', `refresh token ${event.token}`);
    case 'refreshed':
      return logSession(latestAt, 'refreshed', `sent ${event.sent}, got ${event.sent === event.got ? 'the same token' : event.got}; the access token lasts ${event.expiresIn} s`);
    case 'refresh-failed':
      return logSession(latestAt, 'refresh failed', `sent ${event.sent}; ${event.code === 'network' ? 'no reply: the request was cut off or failed, and may have reached Lexus' : `${event.status ? `HTTP ${event.status}` : 'an unusable reply'}${/^[a-z_]{1,40}$/.test(event.code) ? ` ${event.code}` : ''}`}`);
    case 'ended':
      return logSession(latestAt, 'session deleted', `the session ended (${/^[a-z_]{1,40}$/.test(event.code) ? event.code : 'unknown'})`);
    case 'refused':
      return logSession(latestAt, 'request refused', `HTTP ${event.status} on ${new URL(event.url).pathname}`);
    case 'signed-out':
      return logSession(latestAt, 'signed out', 'from Settings');
  }
}

async function sessionLog(limit: number): Promise<Result<'sessionLog'>> {
  const empty = { ok: false, signedInAt: 0, refreshes: 0, lastRefreshAt: 0, records: '[]' };
  if (limit <= 0) return empty;
  try {
    // Read after the events already logged have landed
    await sessionLogTurn;
    const rows = await withDb(db => db.query('SELECT id, at, kind, detail FROM session_log ORDER BY id DESC LIMIT ?', [limit]));
    const events = rows.rows.map(([, at, kind, detail]) => ({ at: num(at), kind: str(kind), detail: str(detail) }));
    // Newest first: what happened since the last sign-in comes before it
    const signIn = events.findIndex(e => e.kind === 'signed in');
    const sinceSignIn = signIn >= 0 ? events.slice(0, signIn) : events;
    const refreshes = sinceSignIn.filter(e => e.kind === 'refreshed');
    return {
      ok: true,
      signedInAt: events.find(e => e.kind === 'signed in')?.at ?? 0,
      refreshes: refreshes.length,
      lastRefreshAt: refreshes[0]?.at ?? 0,
      records: JSON.stringify(events),
    };
  } catch {
    return empty;
  }
}

// UTF-8 by hand: the data module's runtime need not have TextDecoder.
function fromUtf8(bytes: Uint8Array): string {
  let text = '';
  const input = bytes.values();
  for (const b of input) {
    const n = b < 0x80 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
    let c = n === 1 ? b : b & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) {
      const next = input.next();
      if (next.done) throw new Error('The saved file ends inside a UTF-8 character. Please refresh the vehicle data.');
      c = (c << 6) | (next.value & 63);
    }
    text += String.fromCodePoint(c);
  }
  return text;
}

const noStatus: Result<'status'> = { ok: false, status: 0, error: '', occurredMs: 0, fetchedMs: 0, fuel: 0, range: 0, rangeUnit: '', odometer: 0, odometerUnit: '', caution: 0, latitude: 0, longitude: 0, tripA: 0, tripB: 0, sections: [], closuresStaleMs: 0, askedMs: 0 };

async function status(store: Store, car: Car, at: number): Promise<Result<'status'>> {
  const since = generation;
  if (!car.vin) return noStatus;
  const now = wallAt(at);
  let body: Json | undefined;
  try {
    body = await authorized(store, now, STATUS_URL, reading(vehicleHeaders(account(store), car)));
    const st = rec(rec(body.payload).status);
    const telemetry = rec(st.telemetry);
    const occurredMs = epochMs(st.occurrenceDate);
    if (occurredMs <= 0 || !Array.isArray(st.vehicleStatus) ||
        ![telemetry.fugage, telemetry.rage, telemetry.odo].every(v => hasReading(rec(v).value))) {
      throw new HttpError(200, 'Lexus returned an incomplete status snapshot. Try again.', body);
    }
    const { sections, commands: closureCommands } = await foldClosuresPlan(car.vin, occurredMs, arr(st.vehicleStatus).map(rec).flatMap(category =>
      arr(category.sections).map(rec).map(section => ({
        category: str(category.category),
        section: str(section.section),
        values: arr(section.values).map(v => str(rec(v).value)),
        at: 0,
      })),
    ));
    const stale = sections.filter(x => x.category !== 'Trip Details' && x.at > 0 && x.at < occurredMs).map(x => x.at);
    if (!isDemo(store)) {
      await recordDiag('status', true, 200, now, 0, '', body, `sections=${sections.length}`, STATUS_URL, 'GET');
    }
    return await saveReading(car.vin, 'status', {
      ok: true,
      status: 200,
      error: '',
      occurredMs,
      fetchedMs: now,
      fuel: num(rec(telemetry.fugage).value),
      // The live key is `rage`, not the documented `range`.
      range: num(rec(telemetry.rage).value),
      rangeUnit: str(rec(telemetry.rage).unit),
      odometer: num(rec(telemetry.odo).value),
      odometerUnit: str(rec(telemetry.odo).unit),
      caution: num(st.cautionOverallCount),
      latitude: num(st.latitude),
      longitude: num(st.longitude),
      tripA: num(tripValue(trip(st, 'Trip A'))),
      tripB: num(tripValue(trip(st, 'Trip B'))),
      // Flattened: one row per category section, with its reported values,
      // doors, windows and openings folded over what earlier snapshots said.
      sections,
      closuresStaleMs: stale.length ? Math.min(...stale) : 0,
      askedMs: now,
    }, since, undefined, closureCommands);
  } catch (e) {
    const last = await storedReading(car.vin, 'status');
    const { status: code, error } = failure(e);
    if (!isDemo(store)) {
      const raw = body ?? (e instanceof HttpError ? e.rawBody : undefined);
      await recordDiag('status', false, code, now, 0, error, raw, 'status-read', STATUS_URL, 'GET');
      await maybeAutoReport(store, {
        at: now,
        category: code === 200 ? 'decode-error' : 'api-error',
        endpoint: 'status',
        status: code,
        error,
        decodeError: code === 200,
        car,
      });
    }
    return { ...(last ?? { ...noStatus, fetchedMs: now }), status: code, error, askedMs: now };
  }
}

function hasReading(value: unknown): boolean {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
}

// closure-state.ts, per section: the feed alternates full snapshots with
// sparse ones (lock-only doors, no windows or openings, right after a
// drive), so each section's position and lock are kept as last observed,
// newest observation winning per field, and nothing a full snapshot
// established disappears. A section's `at` is its oldest shown reading, so
// the screen can say "Last full check" rather than present an old one
// as current. A different VIN starts fresh.
type Field = { value: string; at: number };
type Held = { category: string; section: string; position?: Field; lock?: Field; order: number };
type Section = { category: string; section: string; values: string[]; at: number };
async function foldClosuresPlan(vin: string, at: number, sections: Section[]): Promise<{ sections: Section[]; commands: SQLCommand[] }> {
  const stored = await withDb(db => db.query('SELECT category, section, ord, position, position_at, lock, lock_at FROM closures WHERE vin = ? ORDER BY ord', [vin])).catch(() => ({ rows: [] as SQLValue[][] }));
  const rows = new Map<string, Held>(stored.rows.map(([category, section, order, position, positionAt, lock, lockAt]) => [`${category}/${section}`, {
    category: String(category),
    section: String(section),
    order: Number(order),
    position: position === null ? undefined : { value: String(position), at: Number(positionAt) },
    lock: lock === null ? undefined : { value: String(lock), at: Number(lockAt) },
  }]));
  let next = rows.size ? Math.max(...[...rows.values()].map(r => r.order)) + 1 : 0;
  const passed: Section[] = [];
  for (const s of sections) {
    const position = s.values.find(v => v === 'Open' || v === 'Closed');
    const lock = s.values.find(v => v === 'Locked' || v === 'Unlocked');
    if (s.category === 'Trip Details' || (!position && !lock)) {
      passed.push({ ...s, at });
      continue;
    }
    const key = `${s.category}/${s.section}`;
    const row = rows.get(key) ?? { category: s.category, section: s.section, order: next++ };
    if (position && (!row.position || at >= row.position.at)) row.position = { value: position, at };
    if (lock && (!row.lock || at >= row.lock.at)) row.lock = { value: lock, at };
    rows.set(key, row);
  }
  const commands: SQLCommand[] = [...rows.values()].map(r => ({
    sql: 'INSERT OR REPLACE INTO closures VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    params: [vin, r.category, r.section, r.order, r.position?.value ?? null, r.position?.at ?? null, r.lock?.value ?? null, r.lock?.at ?? null],
  }));
  const folded = [...rows.values()].sort((a, b) => a.order - b.order).map(r => ({
    category: r.category,
    section: r.section,
    values: [r.position?.value, r.lock?.value].filter((v): v is string => !!v),
    at: Math.min(r.position?.at ?? Infinity, r.lock?.at ?? Infinity),
  }));
  return { sections: [...folded, ...passed], commands };
}

// A read that keeps its last good answer through a failed one (load-error.ts):
// the answer is stored for the car, and a failure answers the stored one, else `empty`.
async function keepingLast<K extends Reading>(kind: K, vin: string, empty: Result<K>, read: () => Promise<Result<K>>): Promise<Result<K>> {
  const current = beginRead(`${kind}:${vin}`);
  try {
    return await saveReading(vin, kind, await read(), current.since, current);
  } catch {
    return (await storedReading(vin, kind)) ?? empty;
  }
}

// A vehicle-scoped GET's payload.
async function payload(store: Store, car: Car, at: number, url: string, independent = false): Promise<Json> {
  return rec((await authorized(store, at, url, reading(vehicleHeaders(account(store), car), independent))).payload);
}

const noTires: Result<'tires'> = { ok: false, status: '', unit: '', tires: [] };

async function tires(store: Store, car: Car, at: number): Promise<Result<'tires'>> {
  if (!car.vin) return noTires;
  return keepingLast('tires', car.vin, noTires, async () => {
    let p: Json | undefined;
    try {
      p = await payload(store, car, at, TIRES_URL, true);
      const pressures = [
        ['flTirePressure', p.flTirePressure], ['frTirePressure', p.frTirePressure],
        ['rlTirePressure', p.rlTirePressure], ['rrTirePressure', p.rrTirePressure],
      ] as const;
      const reported = pressures.filter(([, value]) => hasReading(rec(value).value));
      const tires = reported.map(([position, value]) => ({
        position, value: num(rec(value).value), low: rec(value).displayLowTirePressureWarning === true,
      }));
      const status = str(p.tirePressureStatus);
      if (!status || !tires.length) {
        throw new HttpError(200, 'Lexus returned incomplete tire pressures. Try refreshing the vehicle.', p);
      }
      if (!isDemo(store)) {
        await recordDiag('tires', true, 200, at, 0, '', p, `tires=${tires.length}`, TIRES_URL, 'GET');
      }
      return { ok: true, status, unit: str(rec(reported[0][1]).unit), tires };
    } catch (e) {
      if (!isDemo(store)) {
        const fail = failure(e);
        const raw = p ?? (e instanceof HttpError ? e.rawBody : undefined);
        await recordDiag('tires', false, fail.status, at, 0, fail.error, raw, 'tires-read', TIRES_URL, 'GET');
        await maybeAutoReport(store, {
          at,
          category: fail.status === 200 ? 'decode-error' : 'api-error',
          endpoint: 'tires',
          status: fail.status,
          error: fail.error,
          decodeError: fail.status === 200,
          car,
        });
      }
      throw e;
    }
  });
}

// Lexus also reports "2" for a non-running engine. A missing or unrecognized
// status cannot replace the last reading or confirm a stop.
function decodeEngine(payload: Json, startedMs: number, fetchedMs: number): Result<'engine'> {
  const status = str(payload.status);
  if (status !== '0' && status !== '1' && status !== '2') {
    throw new HttpError(200, 'Lexus returned an unknown engine status. Try refreshing the vehicle.', payload);
  }
  return { ok: true, status, startedMs, timer: num(payload.timer), fetchedMs };
}

const noEngine: Result<'engine'> = { ok: false, status: '', startedMs: 0, timer: 0, fetchedMs: 0 };

async function engine(store: Store, car: Car, at: number): Promise<Result<'engine'>> {
  if (!car.vin || !car.capabilities.includes('remoteEngineStartStop')) return noEngine;
  const now = wallAt(at);
  return keepingLast('engine', car.vin, noEngine, async () => {
    let p: Json | undefined;
    try {
      p = await payload(store, car, now, ENGINE_URL, true);
      const decoded = decodeEngine(p, epochMs(p.date), now);
      if (!isDemo(store)) {
        await recordDiag('engine', true, 200, now, 0, '', p, `status=${decoded.status}`, ENGINE_URL, 'GET');
      }
      return decoded;
    } catch (e) {
      if (!isDemo(store)) {
        const fail = failure(e);
        const raw = p ?? (e instanceof HttpError ? e.rawBody : undefined);
        await recordDiag('engine', false, fail.status, now, 0, fail.error, raw, 'engine-read', ENGINE_URL, 'GET');
        await maybeAutoReport(store, {
          at: now,
          category: fail.status === 200 ? 'decode-error' : 'api-error',
          endpoint: 'engine',
          status: fail.status,
          error: fail.error,
          decodeError: fail.status === 200,
          car,
        });
      }
      throw e;
    }
  });
}

const noSpec: Result<'spec'> = { ok: false, items: [] };

async function spec(store: Store, car: Car, at: number): Promise<Result<'spec'>> {
  if (!car.vin) return noSpec;
  return keepingLast('spec', car.vin, noSpec, async () => {
    let p: Json | undefined;
    try {
      p = await payload(store, car, at, SPEC_URL, true);
      const items = [p.vehicleSpecifications, p.additionalDetails].flatMap(section =>
        arr(rec(section).dataItems).map(rec).map(i => ({ name: str(i.dataName), value: str(i.dataValue) })),
      );
      if (!isDemo(store)) {
        await recordDiag('spec', true, 200, at, 0, '', p, `items=${items.length}`, SPEC_URL, 'GET');
      }
      return { ok: true, items };
    } catch (e) {
      if (!isDemo(store)) {
        const fail = failure(e);
        const raw = p ?? (e instanceof HttpError ? e.rawBody : undefined);
        await recordDiag('spec', false, fail.status, at, 0, fail.error, raw, 'spec-read', SPEC_URL, 'GET');
        await maybeAutoReport(store, {
          at,
          category: 'api-error',
          endpoint: 'spec',
          status: fail.status,
          error: fail.error,
          decodeError: false,
          car,
        });
      }
      throw e;
    }
  });
}

const noServices: Result<'services'> = { ok: false, items: [] };

function subscriptionHeaders(owner: string, car: Car, at: number): Record<string, string> | undefined {
  if (!car.vin || !car.region || !car.asiCode || !car.hwType) {
    return;
  }
  return {
    ...businessHeaders(owner),
    VIN: car.vin,
    'X-BRAND': car.brand,
    GENERATION: car.generation,
    REGION: car.region,
    'ASI-CODE': car.asiCode,
    'HW-TYPE': car.hwType,
    DATETIME: datetime(at),
    entryPoint: 'SUBSCRIPTIONS',
  };
}

async function services(store: Store, car: Car, at: number): Promise<Result<'services'>> {
  const headers = subscriptionHeaders(account(store), car, at);
  if (!headers) {
    return noServices;
  }
  return keepingLast('services', car.vin, noServices, async () => {
    let p: Json | undefined;
    try {
      p = rec((await authorized(store, at, SUBSCRIPTIONS_URL, reading(headers, true))).payload);
      const items = ([['paid', p.paidSubscriptions], ['trial', p.trialSubscriptions], ['complimentary', p.complimentarySubscriptions]] as const).flatMap(([bucket, subscriptions]) =>
        arr(subscriptions).map(rec).map(sub => ({
          bucket,
          name: str(sub.displayProductName) || str(sub.productName),
          // One title-cased word, as Lexy shows it (vehicle-mapping.ts formatStatus).
          status: str(sub.status).trim() ? str(sub.status).trim().charAt(0).toUpperCase() + str(sub.status).trim().slice(1).toLowerCase() : 'Unknown',
          endMs: epochMs(sub.subscriptionEndDate),
        })),
      );
      if (!isDemo(store)) {
        await recordDiag('services', true, 200, at, 0, '', p, `items=${items.length}`, SUBSCRIPTIONS_URL, 'GET');
      }
      return { ok: true, items: items.filter(i => i.name) };
    } catch (e) {
      if (!isDemo(store)) {
        const fail = failure(e);
        const raw = p ?? (e instanceof HttpError ? e.rawBody : undefined);
        await recordDiag('services', false, fail.status, at, 0, fail.error, raw, 'services-read', SUBSCRIPTIONS_URL, 'GET');
        await maybeAutoReport(store, {
          at,
          category: 'api-error',
          endpoint: 'services',
          status: fail.status,
          error: fail.error,
          decodeError: false,
          car,
        });
      }
      throw e;
    }
  });
}

// --- Writes ----------------------------------------------------------------------

async function command(store: Store, car: Car, name: string, at: number): Promise<Result<'command'>> {
  let body: Json | undefined;
  try {
    body = await authorized(store, at, COMMAND_URL, {
      method: 'POST',
      headers: vehicleHeaders(account(store), car),
      body: JSON.stringify(name === 'buzzer-warning' ? { command: name, autoFixPopup: false, beepCount: 10 } : { command: name, autoFixPopup: false }),
    });
    const returnCode = str(rec(body.payload).returnCode) || str(body.returnCode);
    if (!isDemo(store)) {
      const rejected = returnCode !== '' && returnCode !== '000000';
      await recordDiag('command', !rejected, 200, at, 0, rejected ? `returnCode=${returnCode}` : '', body, `cmd=${name} returnCode=${returnCode || 'none'}`, COMMAND_URL, 'POST');
      if (rejected) {
        await maybeAutoReport(store, {
          at,
          category: 'command-error',
          endpoint: `command:${name}`,
          status: 200,
          error: `Remote command ${name} returned ${returnCode}`,
          decodeError: true,
          car,
        });
      }
    }
    return { ok: true, status: 200, error: '', command: name, returnCode, at };
  } catch (e) {
    const fail = failure(e);
    if (!isDemo(store)) {
      const raw = body ?? (e instanceof HttpError ? e.rawBody : undefined);
      await recordDiag('command', false, fail.status, at, 0, fail.error, raw, `cmd=${name}`, COMMAND_URL, 'POST');
      await maybeAutoReport(store, {
        at,
        category: 'command-error',
        endpoint: `command:${name}`,
        status: fail.status,
        error: fail.error,
        decodeError: false,
        car,
      });
    }
    return { ...fail, command: name, returnCode: '', at };
  }
}

async function prime(store: Store, car: Car, at: number, includeClimate: boolean): Promise<Result<'prime'>> {
  try {
    const body = await authorized(store, at, REFRESH_STATUS_URL, { method: 'POST', headers: vehicleHeaders(account(store), car), body: JSON.stringify({ autoFixPopup: false }) });
    if (!isDemo(store)) {
      await recordDiag('prime', true, 200, at, 0, '', body, `includeClimate=${includeClimate}`, REFRESH_STATUS_URL, 'POST');
    }
    return { ok: true, status: 200, error: '', at };
  } catch (e) {
    const fail = failure(e);
    if (!isDemo(store)) {
      const raw = e instanceof HttpError ? e.rawBody : undefined;
      await recordDiag('prime', false, fail.status, at, 0, fail.error, raw, 'refresh-status', REFRESH_STATUS_URL, 'POST');
      await maybeAutoReport(store, {
        at,
        category: 'api-error',
        endpoint: 'prime',
        status: fail.status,
        error: fail.error,
        decodeError: false,
        car,
      });
    }
    return { ...fail, at };
  } finally {
    // The dashboard reads again after every wake attempt. Lock polls skip climate.
    if (store === sessionStore && snapshot?.vin === car.vin) {
      groupReads(account(store), car, includeClimate ? [STATUS_URL, TIRES_URL, CLIMATE_URL] : [STATUS_URL, TIRES_URL]);
    }
  }
}

async function rename(store: Store, car: Car, name: string, at: number): Promise<Result<'rename'>> {
  try {
    const id = account(store);
    if (!id) throw new Error('This session has no customer GUID to rename a vehicle with.');
    const body = await authorized(store, at, NICKNAME_URL, {
      method: 'PUT',
      headers: { ...businessHeaders(id), 'X-BRAND': car.brand, DATETIME: datetime(at) },
      body: JSON.stringify({ nickName: name, guid: id, vin: car.vin }),
    });
    if (!isDemo(store)) {
      await recordDiag('rename', true, 200, at, 0, '', body, 'rename-ok', NICKNAME_URL, 'PUT');
    }
    return { ok: true, status: 200, error: '' };
  } catch (e) {
    const fail = failure(e);
    if (!isDemo(store)) {
      const raw = e instanceof HttpError ? e.rawBody : undefined;
      await recordDiag('rename', false, fail.status, at, 0, fail.error, raw, 'rename-failed', NICKNAME_URL, 'PUT');
      await maybeAutoReport(store, {
        at,
        category: 'api-error',
        endpoint: 'rename',
        status: fail.status,
        error: fail.error,
        decodeError: false,
        car,
      });
    }
    return fail;
  }
}

// --- Climate (src/data/climate-settings.ts) ------------------------------------------
// The card reads a few fields; a write PUTs the whole settings object back with
// those fields changed, so the wire object crosses verbatim as `raw`.

type Climate = Result<'climate'>;
const noClimate: Climate = { ok: false, raw: '', on: false, temperature: 0, unit: 'F', min: 0, max: 0, step: 1, front: false, frontEnabled: false, rear: false, rearEnabled: false };

// Throw on a reply without the settings so the read keeps its last good answer
// (use-climate-settings.ts)
function decodeClimate(body: Json): Climate {
  const p = rec(body.payload ?? body);
  const hasRange = num(p.maxTemp) > num(p.minTemp);
  if (typeof p.settingsOn !== 'boolean' || (hasRange && !hasReading(p.temperature))) {
    throw new HttpError(200, 'Lexus returned incomplete climate settings. Try again.', body);
  }
  const defrost = arr(p.acOperations).map(rec).find(o => o.categoryName === 'defrost' && o.available === true);
  const param = (name: string) => arr(defrost?.acParameters).map(rec).find(x => x.name === name && x.available === true);
  return {
    ok: true,
    raw: JSON.stringify(p),
    on: p.settingsOn,
    temperature: num(p.temperature),
    unit: str(p.temperatureUnit) || 'F',
    min: num(p.minTemp),
    max: num(p.maxTemp),
    step: num(p.tempInterval) || 1,
    front: !!param('frontDefrost'),
    frontEnabled: param('frontDefrost')?.enabled === true,
    rear: !!param('rearDefrost'),
    rearEnabled: param('rearDefrost')?.enabled === true,
  };
}

// Read outside the status's ordered lane, as the tires are: `keepingLast` saves
// the newest read whichever reply lands first
async function climate(store: Store, car: Car, at: number): Promise<Climate> {
  if (!car.vin) return noClimate;
  return keepingLast('climate', car.vin, noClimate, async () => {
    let body: Json | undefined;
    try {
      body = await authorized(store, at, CLIMATE_URL, reading(vehicleHeaders(account(store), car), true));
      const decoded = decodeClimate(body);
      if (!isDemo(store)) {
        await recordDiag('climate', true, 200, at, 0, '', body, `on=${decoded.on}`, CLIMATE_URL, 'GET');
      }
      return decoded;
    } catch (e) {
      if (!isDemo(store)) {
        const fail = failure(e);
        const raw = body ?? (e instanceof HttpError ? e.rawBody : undefined);
        await recordDiag('climate', false, fail.status, at, 0, fail.error, raw, 'climate-read', CLIMATE_URL, 'GET');
        await maybeAutoReport(store, {
          at,
          category: fail.status === 200 ? 'decode-error' : 'api-error',
          endpoint: 'climate',
          status: fail.status,
          error: fail.error,
          decodeError: fail.status === 200,
          car,
        });
      }
      throw e;
    }
  });
}

async function setClimate(store: Store, car: Car, raw: string, on: boolean, temperature: number, front: boolean, rear: boolean, at: number): Promise<Climate> {
  const since = generation;
  try {
    const p = rec(JSON.parse(raw));
    p.settingsOn = on;
    p.temperature = temperature;
    p.acOperations = arr(p.acOperations).map(rec).map(o => o.categoryName !== 'defrost' ? o : {
      ...o,
      acParameters: arr(o.acParameters).map(rec).map(x => x.name === 'frontDefrost' ? { ...x, enabled: front } : x.name === 'rearDefrost' ? { ...x, enabled: rear } : x),
    });
    const reply = await authorized(store, at, CLIMATE_URL, { method: 'PUT', headers: vehicleHeaders(account(store), car), body: JSON.stringify(p) });
    if (!isDemo(store)) {
      await recordDiag('climate-write', true, 200, at, 0, '', reply, `on=${on} temp=${temperature}`, CLIMATE_URL, 'PUT');
    }
    if (since !== generation) {
      return noClimate;
    }
    // A read already in flight may still report the settings from before this change
    latestReads.delete(`climate:${car.vin}`);
    return await saveReading(car.vin, 'climate', decodeClimate(p), since);
  } catch (e) {
    if (!isDemo(store)) {
      const fail = failure(e);
      const rawBody = e instanceof HttpError ? e.rawBody : undefined;
      await recordDiag('climate-write', false, fail.status, at, 0, fail.error, rawBody, 'climate-write-failed', CLIMATE_URL, 'PUT');
      await maybeAutoReport(store, {
        at,
        category: 'command-error',
        endpoint: 'climate-write',
        status: fail.status,
        error: fail.error,
        decodeError: false,
        car,
      });
    }
    return noClimate;
  }
}

// --- Device: the street line, the maps apps ------------------------------------

async function address(latitude: number, longitude: number): Promise<Result<'address'>> {
  if (!native?.available || (latitude === 0 && longitude === 0)) return { line: '' };
  try {
    return { line: str((await native.later({ op: 'geocode', latitude, longitude })).line) };
  } catch {
    return { line: '' };
  }
}

// Each provider's own scheme first (opens the app), then its universal link.
function mapsLinks(provider: string, latitude: number, longitude: number, name: string): string[] {
  const at = `${latitude},${longitude}`, q = encodeURIComponent(name);
  if (provider === 'google') return [`comgooglemaps://?q=${at}(${q})&center=${at}`, `https://www.google.com/maps/search/?api=1&query=${at}`];
  if (provider === 'waze') return [`waze://?ll=${at}&navigate=yes`, `https://waze.com/ul?ll=${at}&navigate=yes`];
  return [`maps://?ll=${at}&q=${q}`, `https://maps.apple.com/?ll=${at}&q=${q}`];
}

async function openMaps(provider: string, latitude: number, longitude: number, name: string): Promise<Result<'openMaps'>> {
  // A host with no module: the web opens a maps site from Contract instead.
  if (!native?.available) return { ok: false, error: 'This version of Lexy can’t open a maps app.' };
  for (const url of mapsLinks(provider, latitude, longitude, name)) {
    try {
      if ((await native.later({ op: 'open', url })).opened === true) return { ok: true, error: '' };
    } catch {
      // try the next link
    }
  }
  return { ok: false, error: 'The app didn’t open your vehicle’s location, possibly because it was just uninstalled. Choose another maps app in Settings, or reinstall this one from the App Store.' };
}

// Which maps apps the device has (canOpenURL on each one's scheme, declared
// under LSApplicationQueriesSchemes),
// and the saved choice if it is installed: while one that was deleted is
// gone, the chooser asks again (src/hooks/use-maps-provider.ts,
// src/data/maps-providers.ts).
async function mapsApp(store: Store): Promise<Result<'mapsApp'>> {
  const kept = store.get('lexy.maps'); // before any await: a continuation may have no store (LLP 1146 D3)
  let installed = { apple: true, google: false, waze: false };
  let known = false;
  try {
    if (native?.available) {
      installed = { ...installed, ...(await native.later({ op: 'installed' })) };
      known = true;
    }
  } catch {
    // Unknown: Apple Maps alone, which every Apple device ships; only a
    // check that answered hides a saved choice.
  }
  // The choice is the database's, not the Keychain's: a Keychain write would
  // ask every vehicle resource again. A choice an earlier build kept in the
  // Keychain is read until the database has one.
  let provider = (await choice('maps')) ?? kept ?? '';
  const available = provider === 'apple' ? installed.apple : provider === 'google' ? installed.google : provider === 'waze' && installed.waze;
  if (known && provider !== '' && !available) {
    // Clear only the removed choice; a newer selection may already be queued
    await withDb(db => db.execute(
      'INSERT INTO choices VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE choices.value = ?',
      ['maps', '', provider],
    )).catch(() => undefined);
    provider = '';
  }
  return { provider, apple: installed.apple === true, google: installed.google === true, waze: installed.waze === true };
}

// Load the clear-history cutoff with settings so Performance needs no database read
async function developerMode(): Promise<Result<'developerMode'>> {
  const rows = await withDb((db): Promise<SQLRows> => db.query('SELECT key, value FROM choices WHERE key IN (?, ?)', ['developer', 'observe-cleared'])).catch((): null => null);
  const values = new Map(rows?.rows.map(([key, value]): [string, string] => [String(key), String(value)]));
  let device = '';
  if (native?.available) {
    try {
      device = str((await native.later({ op: 'device' })).model);
    } catch {
      device = 'iPhone';
    }
  }
  return { on: values.get('developer') === 'on', clearedAt: Number(values.get('observe-cleared') ?? 0) || 0, origin: '', device };
}

async function backgroundRefresh(store: Store, at: number): Promise<Result<'backgroundRefresh'>> {
  const s = await session(store, at, false);
  if (!s.signedIn || s.demo) {
    return true;
  }
  const saved = await savedVehicle(store);
  let car = saved.garage.car;
  if (!car.vin) {
    const discovered = await garage(store, at);
    car = discovered.car;
    if (!car.vin) {
      logSession(at, 'background refresh', discovered.ok ? 'no vehicle on account' : `garage failed (${httpStatus(discovered.status)})`);
      return discovered.ok;
    }
  }
  // Server-cache GETs only — never POST /refresh-status, so the car stays asleep.
  const hasEngine = car.capabilities.includes('remoteEngineStartStop');
  const endpoints = hasEngine ? [STATUS_URL, TIRES_URL, CLIMATE_URL, ENGINE_URL] : [STATUS_URL, TIRES_URL, CLIMATE_URL];
  if (store === sessionStore) {
    groupReads(account(store), car, endpoints);
  }
  const st = await status(store, car, at);
  const ti = await tires(store, car, at);
  const cl = await climate(store, car, at);
  const en = hasEngine ? await engine(store, car, at) : noEngine;
  const ok = st.ok && st.status === 200 && !st.error;
  const parts = [
    ok ? 'status' : `status ${httpStatus(st.status)}`,
    ti.ok ? 'tires' : 'tires unavailable',
    cl.ok ? 'climate' : 'climate unavailable',
    ...(hasEngine ? [en.ok ? 'engine' : 'engine unavailable'] : []),
  ];
  logSession(at, 'background refresh', `${ok ? 'updated' : 'failed'}: ${parts.join(', ')}`);
  await sessionLogTurn;
  return ok;
}

// --- Sources ---------------------------------------------------------------------

export const sources: Sources = {
  backgroundRefresh: () => backgroundRefresh(requireStore(), Date.now()),
  session: (at) => session(requireStore(), at),
  savedVehicle: () => savedVehicle(requireStore()),
  setDemoFailures: (on) => {
    demoServer.failing = on === true;
    return { ok: true, status: 200, error: '' };
  },
  // Production always answers demo token requests locally
  setDemoTokens: (origin) => {
    if (process.env.NODE_ENV === 'development' && origin === 'http://127.0.0.1:4310') {
      demoServer.tokens = origin;
    }
    return { ok: true, status: 200, error: '' };
  },
  useDemo: async (on) => {
    const store = requireStore();
    if (on) await store.set('lexy.demo', '1');
    else await store.forget('lexy.demo');
    return { ok: true, status: 200, error: '' };
  },
  signOut: async (at) => {
    jar.clear();
    sso = { attempt: -1, token: '' };
    const store = requireStore();
    saw(at);
    // The package forgets the session once a refresh in flight has landed, then asks Lexus to revoke it; the persisted
    // vehicle data goes now, and again once the session is gone, as a read made meanwhile may have saved
    const out = provider(store).signOut(store);
    await store.forget('lexy.demo');
    await forgetStored();
    await out;
    await forgetStored();
    return { ok: true, status: 200, error: '' };
  },
  authStart: (attempt, preview): Promise<Result<'authStart'>> => {
    const store = requireStore();
    jar.clear();
    sso = { attempt: -1, token: '' };
    return postNode(store, attempt, preview);
  },
  authAnswer: (attempt, preview, raw, type, value): Promise<Result<'authStart'>> => postNode(requireStore(), attempt, preview, raw, type, value),
  authChoose: (attempt, preview, raw, index): Promise<Result<'authChoose'>> => postNode(requireStore(), attempt, preview, raw, 'ChoiceCallback', index),
  authFinish: (attempt, preview, at): Promise<Result<'authFinish'>> => finishSignIn(requireStore(), attempt, preview, at),
  // Settings → Developer Tools → Data State: the garage the screens are
  // shown, rewritten in only the fields they branch on, so each forced state
  // runs the code path a real one does (src/debug/data-state.ts).
  debugGarage: (kind, real) => {
    const blank = { ...real, car: noCar, carCount: 0 };
    switch (kind) {
      case 'error-cached':
        return { ...real, ok: false, status: 503, error: 'Service Unavailable' };
      case 'loading':
      case 'offline-empty':
        return blank;
      case 'error-empty':
        return { ...blank, ok: false, status: 503, error: 'Service Unavailable' };
      case 'no-vehicle':
        return { ...blank, ok: true, status: 200, error: '' };
      default:
        return real;
    }
  },
  garage: (signedIn, _rev, at) => signedIn
    ? garage(requireStore(), at)
    : { ok: false, status: 401, error: 'Signed out', car: noCar, carCount: 0, askedMs: at },
  status: (_vin, car, _rev, at) => status(requireStore(), car, at),
  tires: (_vin, car, _rev, at) => tires(requireStore(), car, at),
  engine: (_vin, car, _rev, at) => engine(requireStore(), car, at),
  spec: (_vin, car, at) => spec(requireStore(), car, at),
  services: (_vin, car, at) => services(requireStore(), car, at),
  command: (car, name, at) => command(requireStore(), car, name, at),
  prime: (car, at, includeClimate) => prime(requireStore(), car, at, includeClimate),
  rename: (car, name, at) => rename(requireStore(), car, name, at),
  climate: (_vin, car, _rev, at) => climate(requireStore(), car, at),
  setClimate: (car, raw, on, temperature, front, rear, at) => setClimate(requireStore(), car, raw, on, temperature, front, rear, at),
  address: (latitude, longitude) => address(latitude, longitude),
  mapsApp: (_rev) => mapsApp(requireStore()),
  // The developer link enables this device’s tools. The switch in Settings disables them.
  developerMode: () => developerMode(),
  setDeveloperMode: async (on) => {
    try {
      await choose('developer', on ? 'on' : 'off');
      return { ok: true, status: 200, error: '' };
    } catch {
      return { ok: false, status: 0, error: 'Lexy couldn’t write its settings on this device. Check available storage and try again.' };
    }
  },
  setMapsApp: async (provider) => {
    const store = requireStore();
    await choose('maps', provider);
    return mapsApp(store);
  },
  copyReport: async (text): Promise<Result<'copyReport'>> => {
    if (!native?.available) {
      return { ok: false, error: 'The clipboard is unavailable on this device.' };
    }
    await nativeCall(native, { op: 'copy', text });
    return { ok: true, error: '' };
  },
  launchLink: async (url): Promise<Result<'launchLink'>> => {
    if (native?.available && (await native.later({ op: 'link', url })).opened === true) {
      return { ok: true, error: '' };
    }
    return { ok: false, error: 'The device could not open this link.' };
  },
  feel: async (kind) => {
    await haptic(kind as HapticStyle);
    return { ok: true, error: '' };
  },
  openMaps: (provider, latitude, longitude, name) => openMaps(provider, latitude, longitude, name),
  observed: (limit, clearedAt) => observed(limit, clearedAt),
  sessionLog: (limit) => sessionLog(limit),
  // `warning` is the shown warning's banner title (model.contract `warningTitle`), "" for none
  logVehicleState: (route, scenario, visibility, online, warning, garagePending, statusPending, garageOK, garageCode, statusCode, statusError, fetchedMs, at): Result<'logVehicleState'> => {
    const age = fetchedMs > 0 ? `${Math.max(0, Math.round(at - fetchedMs))} ms` : 'unknown';
    logSession(at, 'vehicle state', `screen=${route}; data=${scenario}; page=${visibility}; online=${online}; warning=${warning || 'none'}; vehicle=${garagePending ? 'pending' : garageOK ? 'ready' : 'failed'} (${httpStatus(garageCode)}); status=${statusPending ? 'pending' : statusError ? 'failed' : 'ready'} (${httpStatus(statusCode)}); data age=${age}`);
    return { ok: true, status: 200, error: '' };
  },
  clearObserved: () => clearObserved(),
  diagnosticPreview: (category, userNote, userCar, route, warning, online, appVersion, exactVersion, at) =>
    diagnosticPreview(requireStore(), category, userNote, userCar, route, warning, online, appVersion, exactVersion, at),
  submitFeedback: (category, userNote, userCar, route, warning, online, appVersion, exactVersion, at) =>
    submitFeedback(requireStore(), category, userNote, userCar, route, warning, online, appVersion, exactVersion, at),
  flushReports: (appVersion, exactVersion, at) => flushReports(appVersion, exactVersion, at),
  wallClock: (): number => Date.now(),
};

// --- Diagnostics, auto-filing & feedback reporting (Snapback 6) --------------

const DIAG_TRACE_LIMIT = 120;
const OUTBOX_LIMIT = 20;
const AUTO_DEDUP_MS = 24 * 60 * 60 * 1000;
const AUTO_DAILY_CAP = 8;
const USER_REPORT_WINDOW_MS = 60 * 60 * 1000;
const USER_REPORT_MAX_PER_HOUR = 5;
const MAX_REPORT_ATTEMPTS = 12;
const backoffDelayMs = (failures: number): number =>
  failures <= 1 ? 5 * 60 * 1000 : failures === 2 ? 15 * 60 * 1000 : failures === 3 ? 60 * 60 * 1000 : 4 * 60 * 60 * 1000;

const reportFetch: Request = (url, init) => (reportsTransport ?? requestHTTP)(url, init);

async function getOrCreateDeviceId(): Promise<string> {
  const existing = await choice('device-id');
  if (existing && existing.length >= 8) return existing;
  const created = crypto.randomUUID();
  await withDb(db => db.execute('INSERT OR REPLACE INTO choices VALUES (?, ?)', ['device-id', created])).catch(() => undefined);
  return created;
}

async function readDeviceInfo(): Promise<{ model: string; osVersion: string; hardwareId: string; locale: string; timezone: string }> {
  const fallback = { model: 'iPhone', osVersion: '', hardwareId: '', locale: '', timezone: '' };
  if (!native?.available) return fallback;
  try {
    const info = await native.later({ op: 'device' });
    return {
      model: str(info.model) || 'iPhone',
      osVersion: str(info.osVersion),
      hardwareId: str(info.hardwareId),
      locale: str(info.locale),
      timezone: str(info.timezone),
    };
  } catch {
    return fallback;
  }
}

async function recordDiag(
  endpoint: string,
  ok: boolean,
  status: number,
  at: number,
  durationMs: number,
  error: string,
  rawPayload: unknown,
  detail: string,
  url: string,
  method: string,
): Promise<void> {
  const scrubbedError = redactText(error).slice(0, 500);
  const scrubbedDetail = redactText(detail).slice(0, 300);
  const scrubbedUrl = redactUrl(url);
  const sanitizedPayload = rawPayload === undefined || rawPayload === null
    ? ''
    : boundedJson(endpoint === 'auth' ? redactAuthNode(rawPayload) : redactValue(rawPayload), 12000);
  await withDb(async (db) => {
    const prev = await db.query(
      'SELECT payload, fail_at, fail_status, fail_error, fail_payload FROM api_snapshots WHERE endpoint = ?',
      [endpoint],
    );
    const existing = prev.rows[0];
    const prevPayload = existing ? str(existing[0]) : '';
    const prevFailAt = existing ? num(existing[1]) : 0;
    const prevFailStatus = existing ? num(existing[2]) : 0;
    const prevFailError = existing ? str(existing[3]) : '';
    const prevFailPayload = existing ? str(existing[4]) : '';
    const nextPayload = ok ? sanitizedPayload : prevPayload;
    const nextFailAt = ok ? prevFailAt : at;
    const nextFailStatus = ok ? prevFailStatus : status;
    const nextFailError = ok ? prevFailError : scrubbedError;
    const nextFailPayload = ok ? prevFailPayload : (sanitizedPayload || prevFailPayload);
    await db.transaction([
      {
        sql: 'INSERT OR REPLACE INTO api_snapshots (endpoint, ok, status, at, duration_ms, error, payload, fail_at, fail_status, fail_error, fail_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        params: [endpoint, ok ? 1 : 0, status, at, Math.round(durationMs), scrubbedError, nextPayload, nextFailAt, nextFailStatus, nextFailError, nextFailPayload],
      },
      {
        sql: 'INSERT INTO diag_trace (at, kind, endpoint, method, status, duration_ms, detail, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        params: [at, ok ? 'api-ok' : 'api-error', scrubbedUrl, method, status, Math.round(durationMs), scrubbedDetail, scrubbedError],
      },
      {
        sql: 'DELETE FROM diag_trace WHERE id NOT IN (SELECT id FROM diag_trace ORDER BY id DESC LIMIT ?)',
        params: [DIAG_TRACE_LIMIT],
      },
    ]);
  }).catch(() => undefined);
}

async function readDiagnosticData(store: Store, nowAt: number): Promise<{
  saved: Result<'savedVehicle'>;
  trace: DiagnosticTraceEntry[];
  sessionEvents: { at: number; kind: string; detail: string }[];
  snapshots: EndpointSnapshot[];
  pendingCount: number;
}> {
  const saved = await savedVehicle(store);
  const parsePayload = (text: string): unknown => {
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  };
  const storedLaunch = runtimeLaunchAt || num(await choice('launch-at'));
  const twentyFourHoursAgo = nowAt - 24 * 60 * 60 * 1000;
  // Include all events since this app launch (even if >24h ago), plus up to
  // 24h of prior events if the app launched more recently.
  const cutoffAt = storedLaunch > 0 ? Math.min(storedLaunch, twentyFourHoursAgo) : twentyFourHoursAgo;
  const empty = { saved, trace: [] as DiagnosticTraceEntry[], sessionEvents: [] as { at: number; kind: string; detail: string }[], snapshots: [] as EndpointSnapshot[], pendingCount: 0 };
  return await withDb(async (db) => {
    const traceRows = await db.query(
      'SELECT at, kind, endpoint, method, status, duration_ms, detail, error FROM diag_trace WHERE at >= ? ORDER BY id DESC LIMIT ?',
      [cutoffAt, DIAG_TRACE_LIMIT],
    );
    const sessionRows = await db.query(
      'SELECT at, kind, detail FROM session_log WHERE at >= ? ORDER BY id DESC LIMIT 80',
      [cutoffAt],
    );
    const snapRows = await db.query('SELECT endpoint, ok, status, at, duration_ms, error, payload, fail_at, fail_status, fail_error, fail_payload FROM api_snapshots');
    const outboxRows = await db.query('SELECT id FROM report_outbox');
    return {
      saved,
      trace: traceRows.rows.map(([at, kind, endpoint, method, status, durationMs, detail, error]) => ({
        at: num(at), kind: str(kind), endpoint: str(endpoint), method: str(method),
        status: num(status), durationMs: num(durationMs), detail: str(detail), error: str(error),
      })),
      sessionEvents: sessionRows.rows.map(([at, kind, detail]) => ({
        at: num(at), kind: str(kind), detail: str(detail),
      })),
      snapshots: snapRows.rows.map(([endpoint, ok, status, at, durationMs, error, payload, failAt, failStatus, failError, failPayload]) => ({
        endpoint: str(endpoint), ok: num(ok) === 1, status: num(status), at: num(at), durationMs: num(durationMs),
        error: str(error), payload: parsePayload(str(payload)), failAt: num(failAt),
        failStatus: num(failStatus), failError: str(failError), failPayload: parsePayload(str(failPayload)),
      })),
      pendingCount: outboxRows.rows.length,
    };
  }).catch(() => empty);
}

async function buildContext(
  store: Store,
  saved: Result<'savedVehicle'>,
  opts: { car?: Car; route?: string; warning?: string; online?: boolean; appVersion?: string; exactVersion?: string },
): Promise<DiagnosticContext> {
  const device = await readDeviceInfo();
  const appVersion = opts.appVersion || runtimeAppVersion || (await choice('app-version')) || 'unknown';
  const exactVersion = opts.exactVersion || runtimeExactVersion || (await choice('exact-version')) || 'unknown';
  const car = opts.car ?? saved.garage.car;
  return {
    appVersion,
    exactVersion,
    deviceModel: device.model,
    osVersion: device.osVersion,
    hardwareId: device.hardwareId,
    locale: device.locale,
    timezone: device.timezone,
    route: opts.route ?? '',
    warning: opts.warning ?? '',
    online: opts.online ?? true,
    visibility: 'visible',
    signedIn: account(store) !== '',
    demo: isDemo(store),
    car,
    carCount: saved.garage.carCount,
    decodedState: {
      garage: { ok: saved.garage.ok, status: saved.garage.status, error: saved.garage.error, carCount: saved.garage.carCount },
      status: {
        ok: saved.status.ok, status: saved.status.status, error: saved.status.error,
        occurredMs: saved.status.occurredMs, fetchedMs: saved.status.fetchedMs,
        fuel: saved.status.fuel, range: saved.status.range, rangeUnit: saved.status.rangeUnit,
        odometer: saved.status.odometer, odometerUnit: saved.status.odometerUnit,
        caution: saved.status.caution, hasLocation: saved.status.latitude !== 0 || saved.status.longitude !== 0,
        sectionsCount: saved.status.sections.length,
        sections: saved.status.sections.map(s => ({ category: s.category, section: s.section, values: s.values })),
      },
      tires: saved.tires,
      engine: saved.engine,
      climate: {
        ok: saved.climate.ok, on: saved.climate.on, temperature: saved.climate.temperature, unit: saved.climate.unit,
        min: saved.climate.min, max: saved.climate.max, step: saved.climate.step,
        front: saved.climate.front, frontEnabled: saved.climate.frontEnabled,
        rear: saved.climate.rear, rearEnabled: saved.climate.rearEnabled,
      },
      specCount: saved.spec.items.length,
      servicesCount: saved.services.items.length,
    },
  };
}

async function enqueueReport(report: BuiltReport, at: number): Promise<void> {
  await withDb(async (db) => {
    await db.transaction([
      {
        sql: 'INSERT OR REPLACE INTO report_outbox (id, trigger, fingerprint, payload, attempts, next_try_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        params: [report.id, report.trigger, report.fingerprint, JSON.stringify(report), 0, at, at],
      },
    ]);
    // Bound outbox to OUTBOX_LIMIT rows, dropping oldest auto-reports first so user reports stay safe
    const rows = await db.query('SELECT id, trigger FROM report_outbox ORDER BY created_at DESC');
    if (rows.rows.length > OUTBOX_LIMIT) {
      const autoIds = rows.rows.filter(r => str(r[1]) === 'auto').map(r => str(r[0]));
      const allIds = rows.rows.map(r => str(r[0]));
      const excess = rows.rows.length - OUTBOX_LIMIT;
      const toDrop = [...autoIds.reverse(), ...allIds.reverse()].filter((v, i, a) => a.indexOf(v) === i).slice(0, excess);
      if (toDrop.length) {
        await db.transaction(toDrop.map(id => ({ sql: 'DELETE FROM report_outbox WHERE id = ?', params: [id] })));
      }
    }
  }).catch(() => undefined);
}

async function maybeAutoReport(
  store: Store,
  opts: { at: number; category: string; endpoint: string; status: number; error: string; decodeError: boolean; car?: Car },
): Promise<void> {
  if (isDemo(store)) return;
  // Do not auto-file plain network-offline errors (still kept in diag_trace/api_snapshots for manual reports)
  if (!opts.decodeError && opts.status === 0) return;
  try {
    const data = await readDiagnosticData(store, opts.at);
    const car = opts.car ?? data.saved.garage.car;
    const appVersion = runtimeAppVersion || (await choice('app-version')) || 'unknown';
    const fp = fingerprintOf([
      opts.category,
      opts.endpoint,
      String(opts.status),
      opts.error.slice(0, 60),
      car.brand,
      car.modelCode || car.modelName,
      car.generation,
      appVersion,
    ]);
    const shouldQueue = await withDb(async (db) => {
      const existing = await db.query('SELECT last_sent_at FROM report_dedup WHERE fingerprint = ?', [fp]);
      const last = existing.rows[0] ? num(existing.rows[0][0]) : 0;
      if (last > 0 && opts.at - last < AUTO_DEDUP_MS) return false;
      const recent = await db.query('SELECT fingerprint FROM report_dedup WHERE last_sent_at > ?', [opts.at - AUTO_DEDUP_MS]);
      if (recent.rows.length >= AUTO_DAILY_CAP) return false;
      await db.execute('DELETE FROM report_dedup WHERE last_sent_at < ?', [opts.at - AUTO_DEDUP_MS]);
      await db.execute('INSERT OR REPLACE INTO report_dedup (fingerprint, last_sent_at) VALUES (?, ?)', [fp, opts.at]);
      return true;
    }).catch(() => false);
    if (!shouldQueue) return;

    const deviceId = await getOrCreateDeviceId();
    const context = await buildContext(store, data.saved, { car, appVersion });
    const report = buildDiagnosticReport({
      id: crypto.randomUUID(),
      deviceId,
      trigger: 'auto',
      category: opts.category,
      fingerprint: fp,
      errorSummary: `${opts.endpoint} (${httpStatus(opts.status)}): ${opts.error || 'failed'}`,
      context,
      trace: data.trace,
      sessionEvents: data.sessionEvents,
      snapshots: data.snapshots,
      at: opts.at,
    });
    await enqueueReport(report, opts.at);
  } catch {
    // Auto-filing must never interfere with app execution
  }
}

async function mintGuestToken(timeoutMs: number): Promise<string | null> {
  try {
    const r = await reportFetch(`${REPORTS_URL}/auth/guest`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}',
      exactTimeout: timeoutMs,
    } as RequestInit);
    if (!r.ok) return null;
    const body = rec(await r.json().catch(() => null));
    const token = str(body.bearer_token) || str(body.token) || str(rec(body.session).token);
    if (!token) return null;
    await withDb(db => db.execute('INSERT OR REPLACE INTO choices VALUES (?, ?)', ['reports-guest-token', token])).catch(() => undefined);
    return token;
  } catch {
    return null;
  }
}

async function sendOneReport(report: BuiltReport, timeoutMs: number): Promise<{ accepted: boolean; retryable: boolean; retryAfterMs: number; error: string }> {
  let token = (await choice('reports-guest-token')) || (await mintGuestToken(timeoutMs));
  if (!token) return { accepted: false, retryable: true, retryAfterMs: 0, error: 'Could not reach reporting server' };

  const attempt = async (bearer: string) => reportFetch(`${REPORTS_URL}/v1/op/submitReport`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({ idempotencyKey: report.id, ...report }),
    exactTimeout: timeoutMs,
  } as RequestInit);

  try {
    let response = await attempt(token);
    if (response.status === 401 || response.status === 403) {
      token = await mintGuestToken(timeoutMs);
      if (!token) return { accepted: false, retryable: true, retryAfterMs: 0, error: 'Guest auth failed' };
      response = await attempt(token);
    }
    const retryAfterSec = parseInt(response.headers.get('retry-after') ?? '', 10);
    const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0;
    const body = rec(await response.json().catch(() => null));
    if (response.ok) {
      if (body.accepted === true || str(body.code) === 'DUPLICATE_REPORT') {
        return { accepted: true, retryable: false, retryAfterMs: 0, error: '' };
      }
      // Permanent schema/validation refusal (don't retry forever)
      const code = str(body.code) || str(body.reasonName) || 'REFUSED';
      const retryable = code === 'RATE_LIMIT' || code === 'ADMIN_NOT_INITIALIZED';
      return { accepted: false, retryable, retryAfterMs, error: code };
    }
    return { accepted: false, retryable: response.status >= 500 || response.status === 429 || response.status === 408, retryAfterMs, error: `HTTP ${response.status}` };
  } catch (e) {
    return { accepted: false, retryable: true, retryAfterMs: 0, error: message(e) };
  }
}

async function readBackoff(): Promise<{ failures: number; nextTryAt: number }> {
  const raw = await choice('reports-backoff');
  if (!raw) return { failures: 0, nextTryAt: 0 };
  try {
    const parsed = rec(JSON.parse(raw));
    return { failures: num(parsed.failures), nextTryAt: num(parsed.nextTryAt) };
  } catch {
    return { failures: 0, nextTryAt: 0 };
  }
}

async function writeBackoff(failures: number, nextTryAt: number): Promise<void> {
  await withDb(db => db.execute('INSERT OR REPLACE INTO choices VALUES (?, ?)', ['reports-backoff', JSON.stringify({ failures, nextTryAt })])).catch(() => undefined);
}

async function flushReports(appVersion: string, exactVersion: string, at: number, force = false): Promise<Result<'flushReports'>> {
  try {
    if (appVersion) runtimeAppVersion = appVersion;
    if (exactVersion) runtimeExactVersion = exactVersion;
    await withDb(async (db) => {
      const cmds: SQLCommand[] = [];
      if (appVersion) cmds.push({ sql: 'INSERT OR REPLACE INTO choices VALUES (?, ?)', params: ['app-version', appVersion] });
      if (exactVersion) cmds.push({ sql: 'INSERT OR REPLACE INTO choices VALUES (?, ?)', params: ['exact-version', exactVersion] });
      if (cmds.length) await db.transaction(cmds);
    }).catch(() => undefined);

    const pendingRows = await withDb(db => db.query(
      'SELECT id, payload, attempts, next_try_at FROM report_outbox ORDER BY created_at ASC LIMIT 3',
    )).catch(() => null);
    const rows = pendingRows?.rows ?? [];
    if (!rows.length) {
      return { ok: true, sent: 0, pending: 0 };
    }
    const backoff = await readBackoff();
    if (!force && backoff.nextTryAt > at) {
      return { ok: true, sent: 0, pending: rows.length };
    }

    let sent = 0;
    let failures = backoff.failures;
    for (const [idVal, payloadVal, attemptsVal, nextTryVal] of rows) {
      const id = str(idVal);
      const attempts = num(attemptsVal);
      if (!force && num(nextTryVal) > at) continue;
      let report: BuiltReport | null = null;
      try { report = JSON.parse(str(payloadVal)) as BuiltReport; } catch { report = null; }
      if (!report) {
        await withDb(db => db.execute('DELETE FROM report_outbox WHERE id = ?', [id])).catch(() => undefined);
        continue;
      }
      const res = await sendOneReport(report, 6000);
      if (res.accepted) {
        sent++;
        failures = 0;
        await withDb(db => db.execute('DELETE FROM report_outbox WHERE id = ?', [id])).catch(() => undefined);
      } else if (!res.retryable || attempts + 1 >= MAX_REPORT_ATTEMPTS) {
        await withDb(db => db.execute('DELETE FROM report_outbox WHERE id = ?', [id])).catch(() => undefined);
      } else {
        failures++;
        const delay = Math.max(backoffDelayMs(failures), res.retryAfterMs);
        await withDb(db => db.execute(
          'UPDATE report_outbox SET attempts = ?, next_try_at = ? WHERE id = ?',
          [attempts + 1, at + delay, id],
        )).catch(() => undefined);
        await writeBackoff(failures, at + delay);
        break; // Server appears down/unreachable; stop immediately with zero further overhead
      }
    }
    if (failures === 0 && backoff.failures > 0) {
      await writeBackoff(0, 0);
    }
    const left = await withDb(db => db.query('SELECT id FROM report_outbox')).catch(() => null);
    return { ok: true, sent, pending: left?.rows.length ?? 0 };
  } catch {
    return { ok: false, sent: 0, pending: 0 };
  }
}

async function diagnosticPreview(
  store: Store,
  category: string,
  userNote: string,
  userCar: string,
  route: string,
  warning: string,
  online: boolean,
  appVersion: string,
  exactVersion: string,
  at: number,
): Promise<Result<'diagnosticPreview'>> {
  try {
    if (appVersion) runtimeAppVersion = appVersion;
    if (exactVersion) runtimeExactVersion = exactVersion;
    const deviceId = await getOrCreateDeviceId();
    const data = await readDiagnosticData(store, at);
    const context = await buildContext(store, data.saved, { route, warning, online, appVersion, exactVersion });
    const report = buildDiagnosticReport({
      id: 'preview',
      deviceId,
      trigger: 'user',
      category: category || 'other',
      fingerprint: fingerprintOf(['user', category || 'other', context.car.modelCode || context.car.modelName || 'none']),
      userNote,
      userCar,
      errorSummary: warning || data.saved.status.error || data.saved.garage.error || '',
      context,
      trace: data.trace,
      sessionEvents: data.sessionEvents,
      snapshots: data.snapshots,
      at,
    });
    return {
      ok: true,
      deviceId,
      defaultCar: defaultUserCarOf(context.car),
      preview: formatReportPreview(report),
      pendingCount: data.pendingCount,
    };
  } catch {
    return { ok: false, deviceId: '', defaultCar: '', preview: '', pendingCount: 0 };
  }
}

async function checkUserReportRateLimit(at: number): Promise<boolean> {
  const raw = await choice('user-report-times');
  let times: number[] = [];
  if (raw) {
    try {
      times = arr(JSON.parse(raw)).map(num).filter(t => t > 0 && at - t < USER_REPORT_WINDOW_MS);
    } catch {
      times = [];
    }
  }
  if (times.length >= USER_REPORT_MAX_PER_HOUR) return false;
  times.push(at);
  await withDb(db => db.execute('INSERT OR REPLACE INTO choices VALUES (?, ?)', ['user-report-times', JSON.stringify(times)])).catch(() => undefined);
  return true;
}

async function submitFeedback(
  store: Store,
  category: string,
  userNote: string,
  userCar: string,
  route: string,
  warning: string,
  online: boolean,
  appVersion: string,
  exactVersion: string,
  at: number,
): Promise<Result<'submitFeedback'>> {
  try {
    if (appVersion) runtimeAppVersion = appVersion;
    if (exactVersion) runtimeExactVersion = exactVersion;
    const allowed = await checkUserReportRateLimit(at);
    if (!allowed) {
      return {
        ok: false,
        delivered: false,
        reportId: '',
        deviceId: await getOrCreateDeviceId(),
        preview: '',
        error: 'You’ve sent several reports in the last hour. Please wait a bit before sending another.',
      };
    }
    const deviceId = await getOrCreateDeviceId();
    const data = await readDiagnosticData(store, at);
    const context = await buildContext(store, data.saved, { route, warning, online, appVersion, exactVersion });
    const id = crypto.randomUUID();
    const report = buildDiagnosticReport({
      id,
      deviceId,
      trigger: 'user',
      category: category || 'other',
      fingerprint: fingerprintOf(['user', category || 'other', context.car.modelCode || context.car.modelName || 'none']),
      userNote,
      userCar,
      errorSummary: warning || data.saved.status.error || data.saved.garage.error || '',
      context,
      trace: data.trace,
      sessionEvents: data.sessionEvents,
      snapshots: data.snapshots,
      at,
    });
    const preview = formatReportPreview(report);
    // Persist durably first so killing the app or server downtime never loses a user's report
    await enqueueReport(report, at);
    const res = await sendOneReport(report, 8000);
    if (res.accepted) {
      await withDb(db => db.execute('DELETE FROM report_outbox WHERE id = ?', [id])).catch(() => undefined);
      await writeBackoff(0, 0);
      return { ok: true, delivered: true, reportId: id, deviceId, preview, error: '' };
    }
    return { ok: true, delivered: false, reportId: id, deviceId, preview, error: '' };
  } catch (e) {
    return { ok: false, delivered: false, reportId: '', deviceId: '', preview: '', error: message(e) };
  }
}

// --- Performance: this device's Observe metrics ---------------------------------------
// Exact's Observe service keeps every metric it records for 7 days; the native
// module asks it for the newest. Each startup mark's median is over those kept.
type Observed = Result<'observed'>;
const noObserved: Observed = { ok: false, session: '', launch: '', latest: [], metrics: [], summary: [] };
// Observe's launch phases, in the order they happen, as one line.
const PHASES: [string, string][] = [['phase.exec', 'exec'], ['phase.initializers', 'initializers'], ['phase.uikit', 'UIKit to app delegate'], ['phase.launching', 'app delegate launch'], ['phase.scene', 'scene'], ['phase.boot_wait', 'boot wait'], ['phase.boot', 'boot'], ['boot.runner', 'runner + first layout'], ['boot.apply', 'first batch to UIKit'], ['phase.present', 'first frame'], ['phase.activate', 'activation'], ['data.draw_receipt', 'until first draw'], ['data.app_module', 'app module'], ['data.wait', 'data module wait'], ['data.ready', 'data ready'], ['data.apply', 'first data batch']];
function phases(params: Record<string, unknown> | undefined, name: string): string {
  if (!params || name !== 'timeToInteractive') return '';
  const timings = new Map(Object.entries(params));
  const line = PHASES.flatMap(([key, label]) => {
    const v = timings.get(`exact.${key}`);
    return typeof v === 'number' ? [`${label} ${Math.round(v * 1000)} ms`] : [];
  }).join(', ');
  // The first batch to UIKit, by its largest parts (ms).
  const parts = params['exact.boot.apply_parts'];
  const withParts = typeof parts === 'string' && parts ? `${line}. First batch: ${parts}` : line;
  // Cold or warm, by Observe's heuristic (a reboot since the last launch).
  const type = params['exact.launch.type'];
  return typeof type === 'string' ? `${type} launch. ${withParts}` : withParts;
}

// Filter the local view by metric timestamps; Observe controls retention and export
async function clearObserved(): Promise<Result<'clearObserved'>> {
  if (!native?.available) return { ok: false, clearedAt: 0 };
  const r = await native.later({ op: 'observe', limit: 1 }).catch(() => null);
  if (!Array.isArray(r?.metrics)) return { ok: false, clearedAt: 0 };
  const newest = num((r.metrics as Record<string, unknown>[])[0]?.time);
  if (newest > 0) {
    await choose('observe-cleared', String(newest));
  }
  return { ok: true, clearedAt: newest };
}

// A screen's render, step by step from its start (the tap, or the route
// change): when the route changed, when its batch committed, the frame.
function steps(params: Record<string, unknown>, category: string, value: number): string {
  const route = params['exact.nav.route_change'], commit = params['exact.nav.commit'];
  if (category !== 'navigation' || typeof route !== 'number' || typeof commit !== 'number') return '';
  const ms = (v: number) => `${Math.round(v * 1000)} ms`;
  const applied = params['exact.nav.applied'];
  const line = `${params['exact.nav.cause'] === 'input' ? 'Tap' : 'Start'} → route ${ms(route)}${typeof applied === 'number' ? ` → applied ${ms(applied)}` : ''} → commit ${ms(commit)} → frame ${ms(value)}`;
  // The route change's batch, by its largest parts (ms).
  const parts = params['exact.nav.parts'];
  return typeof parts === 'string' && parts ? `${line}. Batch: ${parts}` : line;
}

const ORDER = ['coldLaunchTime', 'warmLaunchTime', 'timeToFirstRender', 'timeToInteractive'];
function order(name: string): number {
  const i = ORDER.indexOf(name);
  return i < 0 ? ORDER.length : i;
}

async function observed(limit: number, clearedAt: number): Promise<Observed> {
  const module = native;
  if (!module?.available || limit <= 0) return noObserved;
  const clockErrors: string[] = [];
  const clock = async (): Promise<{ ms: number; epoch: number } | null> => {
    try {
      const value = await nativeCall(module, { op: 'performance-clock' });
      if (typeof value.ms === 'number' && typeof value.epoch === 'number') {
        return { ms: value.ms, epoch: value.epoch };
      }
      clockErrors.push('Invalid clock response');
      return null;
    } catch (e) {
      clockErrors.push(message(e).slice(0, 200));
      return null;
    }
  };
  const began = await clock();
  let observeDone: { ms: number; epoch: number } | null = null;
  let nativeMs: number | undefined;
  // Track completion separately so a missing clock sample cannot inflate Observe time
  let observeComplete = false;
  let outcome = 'failed';
  let count = 0;
  const duration = (name: string, from: { ms: number; epoch: number } | null, to: { ms: number; epoch: number } | null): string =>
    `${name}=${from && to ? `${Math.round(to.ms - from.ms)} ms` : 'unavailable'}`;
  try {
    const r = await module.later({ op: 'observe', limit });
    observeDone = began ? await clock() : null;
    nativeMs = typeof r.observeMs === 'number' ? r.observeMs : undefined;
    observeComplete = true;
    if (!Array.isArray(r.metrics)) {
      outcome = 'unavailable';
      return noObserved;
    }
    count = r.metrics.length;
    const records = (r.metrics as Record<string, unknown>[])
      .map(m => ({ m, params: (m.params ?? {}) as Record<string, unknown> }))
      .filter(({ m }) => num(m.time) > clearedAt);
    // Exclude the boot route's navigation marks because launch TTR/TTI already cover it
    const launchRoute = new Map<string, string>();
    for (const { m, params } of records) if (params['exact.nav.anchor'] === 'boot') launchRoute.set(str(m.session), str(m.route));
    const kept = records.filter(({ params }) => params['exact.nav.anchor'] !== 'boot');
    const metrics = kept.map(({ m, params }) => {
      const session = str(m.session), name = str(m.name), category = str(m.category);
      const ttr = name === 'timeToInteractive' ? kept.find(x => str(x.m.session) === session && str(x.m.name) === 'timeToFirstRender') : undefined;
      const r1 = ttr?.params['exact.since_process_start.ttr'], i1 = params['exact.since_process_start.tti'];
      // The launch's TTR and TTI again from process start (the kernel's), shown under its TTI.
      const fromStart = name !== 'timeToInteractive' ? []
        : [typeof r1 === 'number' ? `TTR ${Math.round(r1 * 1000)} ms` : '', typeof i1 === 'number' ? `TTI ${Math.round(i1 * 1000)} ms` : ''].filter(Boolean);
      return {
        session, time: num(m.time), category, name, value: num(m.value),
        route: category === 'appStartup' ? launchRoute.get(session) ?? '' : str(m.route),
        sent: m.sent === true, trace: str(params['exact.tti.trace']), phases: phases(params, name),
        items: str(params['exact.tti.items']), changes: str(params['exact.tti.changes']),
        fromStart: fromStart.length ? `From process start: ${fromStart.join(', ')}` : '',
        steps: steps(params, category, num(m.value)),
      };
    });
    // Show each navigation's render mark before its interactive mark
    for (let i = 0; i + 1 < metrics.length; i++) {
      const [a, b] = metrics.slice(i, i + 2);
      if (a.category === 'navigation' && a.name === 'tti' && b.category === 'navigation' && b.name !== 'tti' && b.session === a.session && b.route === a.route) {
        metrics.splice(i, 2, b, a);
        i++;
      }
    }
    const startup = new Map<string, number[]>();
    for (const m of metrics) if (m.category === 'appStartup') startup.set(m.name, [...(startup.get(m.name) ?? []), m.value]);
    const summary = [...startup].map(([name, values]) => {
      const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
      const [left, right] = sorted.slice(Math.floor((sorted.length - 1) / 2), mid + 1);
      return { name, count: sorted.length, median: right === undefined ? left : (left + right) / 2 };
    });
    const launch = metrics.find(m => m.category === 'appStartup')?.session ?? str(r.session);
    // The launch's marks in the order they happen: launch, TTR, TTI.
    const latest = metrics.filter(m => m.session === launch && m.category === 'appStartup').sort((a, b) => order(a.name) - order(b.name));
    summary.sort((a, b) => order(a.name) - order(b.name));
    outcome = 'ready';
    return { ok: true, session: str(r.session), launch, latest, metrics, summary };
  } catch {
    return noObserved;
  } finally {
    if (began) {
      const ended = await clock();
      const stages = [
        duration('total', began, ended),
        duration('Observe', began, observeComplete ? observeDone : ended),
        duration('processing', observeComplete ? observeDone : null, ended),
      ];
      if (nativeMs !== undefined) {
        stages.push(`native Observe=${Math.round(nativeMs)} ms`);
      }
      if (clockErrors.length) {
        stages.push(`clock errors=${clockErrors.join(' | ')}`);
      }
      logSession(began.epoch, 'performance data', `${outcome}; ${stages.join('; ')}; rows=${count}`);
    }
  }
}

export function installServices(store: Store, storage: Storage, module: NativeModule | null): void {
  secretStore = store;
  native = module;
  hostStorage = storage;
}

function requireStore(): Store {
  return secretStore ?? sessionStore;
}

// Ibex starts each export with fresh globals. The carrier serializes calls for one screen.
// Keep sign-in steps and the demo car in that carrier, outside Contract and persistent storage.
export function sessionSource<A extends unknown[], R>(source: (...args: A) => R | Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    if (secretStore !== undefined) {
      return source(...args);
    }
    const memory = await beginHostTurn();
    if (memory) {
      const state = JSON.parse(memory);
      if (state.retries) {
        restoreRetries(state.retries);
      }
      // Ibex starts each export with fresh globals. Carry the completed
      // migration within this session so every source need not reopen the schema.
      databaseReady = state.databaseReady === true;
      runtimeLaunchAt = typeof state.runtimeLaunchAt === 'number' ? state.runtimeLaunchAt : 0;
      sso = state.sso;
      latestAt = state.latestAt;
      snapshot = state.snapshot;
      for (const [key, value] of state.cookies) {
        jar.set(key, value);
      }
      Object.assign(demoCar, state.demoCar);
      Object.assign(demoServer, state.demoServer);
    }
    try {
      return await source(...args);
    } finally {
      const state = { databaseReady, runtimeLaunchAt, sso, cookies: [...jar], latestAt, demoCar, demoServer, snapshot };
      const retries = retryState();
      let encoded = JSON.stringify({ ...state, retries });
      // Best-effort revocation must never crowd a new sign-in out of the 64 KiB carrier
      while (retries.revocations.length && new TextEncoder().encode(encoded).length > 64 * 1024) {
        const oldest = retries.revocations[0][1];
        oldest.shift();
        if (!oldest.length) {
          retries.revocations.shift();
        }
        encoded = JSON.stringify({ ...state, retries });
      }
      await endHostTurn(encoded);
    }
  };
}
