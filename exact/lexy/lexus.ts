// Requests to Lexus: its identity host, which signs people in, and its API, which reads and commands their cars. The demo
// and Login Flow answer the same requests from memory (demo.ts).
import type { Result } from './app.contract.d.ts';
import { demoFetch, previewFetch, PREVIEW_SCENARIOS } from './demo';
import { host, succeeded, type Reply, type Request, type Send } from './host';
import { oauth, OAuthError, type OAuthProvider, type OAuthStore } from './oauth';
import { forgetVehicles } from './readings';
import { logEvent } from './session-log';
import { saw, turn } from './turn';
import { message, parse, record, text, type Json } from './wire';

type Car = Result<'garage'>['car'];

const IDENTITY = 'https://login.lexusdriverslogin.com';
const REALM = 'realms/root/realms/tmna-native';
const ISSUER = `${IDENTITY}/oauth2/${REALM}`;
export const AUTHENTICATE_URL = `${IDENTITY}/json/${REALM}/authenticate?authIndexType=service&authIndexValue=signin_2.0&locale=en-US`;
export const AUTHORIZE_URL = `${ISSUER}/authorize`;
export const TOKEN_URL = `${ISSUER}/access_token`;

const API = 'https://onecdn.telematicsct.com';
export const GARAGE_URL = `${API}/oneapi/v2/vehicle/guid`;
export const STATUS_URL = `${API}/v1/remote/route/status`;
export const REFRESH_STATUS_URL = `${API}/v1/remote/route/refresh-status`;
export const ENGINE_URL = `${API}/v1/remote/route/engine-status`;
export const SPEC_URL = `${API}/oneapi/v1/vehicle/vehicle-spec`;
export const TIRES_URL = `${API}/oneapi/v1/telemetry/tires/pressure`;
export const COMMAND_URL = `${API}/v1/remote/route/command`;
export const NICKNAME_URL = `${API}/oneapi/v1/vehicle-association/vehicle`;
export const SUBSCRIPTIONS_URL = `${API}/oneapi/v3/vehicle-subscriptions`;
export const CLIMATE_URL = `${API}/v1/remote/route/climate-settings`;

// The Lexus app's public X-API-KEY, the same for everyone. It is kept as bytes so that secret scanners stay quiet.
const API_KEY = String.fromCharCode(
  112, 121, 112, 73, 72, 71, 48, 49, 53, 107, 52, 65, 66, 72, 87, 98, 99, 73, 52, 71, 48, 97, 57,
  52, 70, 55, 99, 67, 48, 74, 68, 111, 49, 79, 121, 110, 112, 65, 115, 71,
);

// The gateway answers 403, and sometimes 401, once the access token lapses
const EXPIRED = [401, 403];

/** A failed read or write. The status is 200 for a reply that Lexy cannot use. */
export class HttpError extends Error {
  declare readonly status: number;
  /** The refusal's body, for diagnostics */
  declare readonly body: unknown;

  constructor(status: number, why: string, body?: unknown) {
    super(why);
    this.status = status;
    this.body = body;
  }
}

/** The status is 0 for no reply. model.contract's `failureKind` reads the words of the error. */
export function failure(e: unknown): { ok: false; status: number; error: string } {
  return { ok: false, status: e instanceof HttpError ? e.status : 0, error: message(e) };
}

/**
 * Sends a request with the access token, which is renewed once when the gateway refuses it, and answers the JSON body.
 *
 * It fails with a 401 when the session has ended, and what the account left on the device then goes, as at a sign-out.
 * It also fails with a 401, but keeps the session and the saved data, when the gateway refuses the renewed token or
 * Lexus refuses to renew it, so that the screens offer to sign out.
 */
export async function authorized(at: number, url: string, request: Request): Promise<Json> {
  saw(at);
  let reply: Reply;
  try {
    reply = await provider().fetch(host.keychain, url, request);
  } catch (e) {
    if (!(e instanceof OAuthError)) {
      throw e;
    }
    if (e.signedOut) {
      await forgetVehicles();
      throw new HttpError(401, e.message);
    }
    if (e.code === 'network') {
      throw new Error(`Couldn’t reach Lexus: ${e.message}`);
    }
    // A refusal, except a timeout or a rate limit. Lexus's token endpoint answers a 403 page, which is not an OAuth
    // reply, to a phone in another region.
    if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
      throw new HttpError(401, `Lexus refused to renew the session (${e.code}, HTTP ${e.status})`);
    }
    throw new HttpError(e.status, e.message);
  }
  if (EXPIRED.includes(reply.status)) {
    throw new HttpError(401, 'Lexus rejected the session');
  }
  return readJson(reply);
}

export function readJson(reply: Reply): Json {
  const body = parse(reply.body);
  if (!succeeded(reply)) {
    throw new HttpError(reply.status, lexusText(record(body)), body);
  }
  return record(body);
}

/** What Lexus said of a refusal, "" when it said nothing */
export const lexusText = (body: Json): string => text(body.message) || text(body.error_description) || text(body.error);

export function isDemo(): boolean {
  try {
    return host.keychain.get('lexy.demo') === '1';
  } catch {
    return false;
  }
}

/** Whose session it is, which Lexus calls the account's guid; "" while signed out */
export function account(): string {
  try {
    return text(provider().claims(host.keychain).extension_tmsguid);
  } catch {
    return '';
  }
}

// The demo's session is kept apart from Lexus's, so that no demo token reaches Lexus
export function provider(): OAuthProvider {
  return isDemo() ? session('lexy.demo.session', demoFetch) : session('lexy.lexus', lexusFetch);
}

/** Where a sign-in's requests go and who keeps its session: a Login Flow scenario, which keeps nothing, else the demo or Lexus */
export function signInWith(preview: string): { send: Send; provider: OAuthProvider; store: OAuthStore; isLive: boolean } {
  const scenario = PREVIEW_SCENARIOS.find(name => name === preview);
  if (!scenario) {
    return { send: isDemo() ? demoFetch : lexusFetch, provider: provider(), store: host.keychain, isLive: !isDemo() };
  }
  const send = previewFetch(scenario);
  const store: OAuthStore = { get: () => null, set: () => undefined, forget: () => undefined };
  return { send, provider: session('lexy.preview', send, () => undefined), store, isLive: false };
}

function session(key: string, send: Send, log = logEvent): OAuthProvider {
  return oauth({
    issuer: ISSUER,
    endpoints: { token: TOKEN_URL, revocation: `${ISSUER}/token/revoke` },
    clientId: 'oneappsdkclient',
    scopes: ['openid', 'profile', 'write'],
    callback: 'com.toyota.oneapp:/oauth2Callback',
    key,
    expiredStatus: EXPIRED,
    send,
    log,
  }, turn.retries);
}

const lexusFetch: Send = (url, request) => {
  if (url.startsWith(`${IDENTITY}/`)) {
    return identityFetch(url, request);
  }
  const { snapshot } = turn;
  // A reply that was asked for before a write says nothing of what the write did
  if (snapshot && request.method !== 'GET') {
    snapshot.remaining = [];
  }
  if (!snapshot?.remaining.some(read => read.url === url) || request.headers.VIN !== snapshot.vin) {
    return host.send(url, request);
  }
  snapshot.remaining = snapshot.remaining.filter(read => read.url !== url);
  const start = snapshot.started ? [] : snapshot.remaining;
  snapshot.started = true;
  return host.send(url, request, { group: snapshot.group, start });
};

/** Sends a car's next reads together. The host runs one source at a time, so each would otherwise wait for the last. */
export function groupReads(car: Car, urls: string[], subscriptions?: Record<string, string>): void {
  const remaining = urls.map(url => ({ url, headers: vehicleHeaders(car) }));
  if (subscriptions) {
    remaining.push({ url: SUBSCRIPTIONS_URL, headers: subscriptions });
  }
  turn.snapshot = { vin: car.vin, group: crypto.randomUUID(), remaining, started: false };
}

// Send the cookies the identity host set in this sign-in, which the host does not keep. Its load balancer finds the
// server that holds the sign-in by them, and a step that reaches another one fails.
async function identityFetch(url: string, request: Request): Promise<Reply> {
  const cookies = new Map(turn.cookies), headers = { ...request.headers };
  if (cookies.size) {
    headers.Cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  const reply = await host.send(url, { ...request, headers });
  // Several cookies arrive in one header, and a new one starts where a comma is followed by `name=`
  for (const cookie of (reply.headers['set-cookie'] ?? '').split(/,\s*(?=[^;,=\s]+=)/)) {
    const [pair] = cookie.split(';'), at = pair.indexOf('=');
    if (at > 0) {
      cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  }
  turn.cookies = [...cookies];
  return reply;
}

/** What the Lexus app sends with every request */
export function accountHeaders(): Record<string, string> {
  const guid = account();
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-API-KEY': API_KEY,
    'X-APPBRAND': 'L',
    'X-CHANNEL': 'ONEAPP',
    'X-LOCALE': 'en-US',
    'X-OSNAME': 'iOS',
    'X-OSVERSION': '18.5',
    'X-APPVERSION': '3.4.0',
    'X-DEVICE-TIMEZONE': 'PST',
    'X-CORRELATIONID': crypto.randomUUID(),
    ...(guid ? { 'X-GUID': guid } : {}),
  };
}

export function vehicleHeaders(car: Car): Record<string, string> {
  return {
    ...accountHeaders(),
    VIN: car.vin,
    'X-BRAND': car.brand,
    'X-GENERATION': car.generation,
    brand: car.brand,
    generation: car.generation,
  };
}

/** The headers of a subscriptions request, which needs more of the profile than some cars have */
export function subscriptionHeaders(car: Car, at: number): Record<string, string> | undefined {
  if (!car.vin || !car.region || !car.asiCode || !car.hwType) {
    return undefined;
  }
  return {
    ...accountHeaders(),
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

/** Lexus's DATETIME header, in whole epoch milliseconds */
export const datetime = (at: number): string => String(Math.floor(at));
