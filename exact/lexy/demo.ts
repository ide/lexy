// A Lexus in memory, for the demo account and for Login Flow in Developer Tools. It answers the wire shapes that the
// real hosts do, so every decoder and screen runs as it does on a real account.
import { host, type Reply, type Request, type Send } from './host';
import { turn } from './turn';
import { list, parse, record, toBase64url, type Json } from './wire';

// A vehicle call takes as long as Lexus's do, so that a refresh shows as one. Signing in to the demo is one tap, so it
// does not wait.
export const ROUND_TRIP_MS = 1000;
// The car acts on a command some time after accepting it, so that confirming a lock has something to wait for
const ACT_AFTER_MS = 3000;
const ACCESS_MS = 3_600_000;
const PREVIEW_LATENCY_MS = 350;

interface Car {
  locked: boolean;
  trunkOpen: boolean;
  /** When the engine started, 0 while it is off */
  engineSince: number;
  nickName: string;
  pending: Sent[];
  /** When the car last reported: a while before the first read, then as it acts on a command or is asked to report */
  reportedAt: number;
}

interface Sent {
  command: string;
  at: number;
}

const newCar = (): Car => ({ locked: true, trunkOpen: false, engineSince: 0, nickName: 'Demo Vehicle', pending: [], reportedAt: 0 });

const newClimate = (): Json => ({
  settingsOn: true, temperature: 72, temperatureUnit: 'F', minTemp: 65, maxTemp: 85, tempInterval: 1,
  acOperations: [{ categoryName: 'defrost', categoryDisplayName: 'Defrost', available: true, acParameters: [
    { name: 'frontDefrost', displayName: 'Front Defrost', iconUrl: null, available: true, enabled: false },
    { name: 'rearDefrost', displayName: 'Rear Defrost', iconUrl: null, available: true, enabled: false },
  ] }],
});

export const car = newCar();
export const server = {
  /** The time and paths of the reads that share one round trip */
  readAt: -1,
  paths: [] as string[],
  /** Settings → Simulate Server Errors: each write fails after its usual wait, while reads still answer */
  failing: false,
  /** The sign-in that was renewed last, and the number of its latest refresh token */
  renewed: { chain: '', count: 0 },
  climate: newClimate(),
};

export function resetDemo(): void {
  Object.assign(car, newCar());
  Object.assign(server, { readAt: -1, paths: [], failing: false, renewed: { chain: '', count: 0 }, climate: newClimate() });
}

// --- The demo account ------------------------------------------------------------

export const demoFetch: Send = async (url, request) => {
  const path = new URL(url).pathname, body = record(parse(request.body ?? ''));
  if (path.endsWith('/authenticate')) {
    return authenticate(body);
  }
  const signIn = await identity(url, request, turn.latestAt);
  if (signIn) {
    return signIn;
  }
  if (isExpired(request.headers.Authorization)) {
    return reply(403, { message: 'The demo access token has expired.' });
  }
  // The reads of one refresh go out together, so only the first of them waits
  const isReading = request.method === 'GET' && path !== '/oneapi/v2/vehicle/guid';
  if (!isReading || turn.latestAt !== server.readAt || server.paths.includes(path)) {
    server.readAt = isReading ? turn.latestAt : -1;
    server.paths = [];
    await wait(ROUND_TRIP_MS);
  }
  if (isReading) {
    server.paths.push(path);
  }
  return vehicle(path, request.method, body, turn.latestAt + ROUND_TRIP_MS);
};

async function vehicle(path: string, method: Request['method'], body: Json, at: number): Promise<Reply> {
  switch (path) {
    case '/oneapi/v2/vehicle/guid':
      return reply(200, discovery());
    case '/v1/remote/route/status':
      return reply(200, status(await untilDue(at)));
    case '/v1/remote/route/refresh-status':
      car.reportedAt = Math.max(car.reportedAt, at);
      return reply(200, { payload: { returnCode: '000000' } });
    case '/v1/remote/route/engine-status':
      settle(await untilDue(at));
      return reply(200, { payload: { vin: VIN, status: car.engineSince ? '1' : '0', date: car.engineSince ? iso(car.engineSince) : '', timer: 20 } });
    case '/oneapi/v1/telemetry/tires/pressure':
      return reply(200, tires);
    case '/oneapi/v1/vehicle/vehicle-spec':
      return reply(200, spec);
    case '/oneapi/v3/vehicle-subscriptions':
      return reply(200, subscriptions);
    case '/v1/remote/route/climate-settings':
      if (method === 'PUT') {
        return written(() => { Object.assign(server.climate, body); }, server.climate);
      }
      return reply(200, { payload: server.climate });
    case '/v1/remote/route/command':
      return written(() => { car.pending.push({ command: String(body.command), at }); }, { returnCode: '000000' });
    case '/oneapi/v1/vehicle-association/vehicle':
      return written(() => { car.nickName = String(body.nickName); }, {});
    default:
      return reply(404, { message: `The demo has no ${path}` });
  }
}

function written(write: () => void, payload: Json): Reply {
  if (server.failing) {
    return reply(500, { message: 'The demo server is simulating an error.' });
  }
  write();
  return reply(200, { payload });
}

// Answer a read once the commands in flight have acted, as a car reporting back would. The app reads the status as soon
// as a command is accepted, so its pending label lasts no longer than the car takes.
async function untilDue(at: number): Promise<number> {
  const due = Math.max(at, ...car.pending.map(sent => sent.at + ACT_AFTER_MS));
  if (due > at) {
    await wait(due - at);
  }
  return due;
}

function settle(at: number): void {
  const isDue = (sent: Sent): boolean => sent.at + ACT_AFTER_MS <= at;
  for (const sent of car.pending.filter(isDue)) {
    const acted = sent.at + ACT_AFTER_MS;
    switch (sent.command) {
      case 'door-lock': car.locked = true; break;
      case 'door-unlock': car.locked = false; break;
      case 'trunk-lock': car.trunkOpen = false; break;
      case 'trunk-unlock': car.trunkOpen = true; break;
      case 'engine-start': car.engineSince = acted; break;
      case 'engine-stop': car.engineSince = 0; break;
    }
    car.reportedAt = Math.max(car.reportedAt, acted);
  }
  car.pending = car.pending.filter(sent => !isDue(sent));
}

const VIN = 'DEMO0000000000000';

const discovery = (): Json => ({
  payload: [{
    vin: VIN, brand: 'L', generation: '21MM', region: 'US', asiCode: 'JG', hwType: '211',
    nickName: car.nickName, modelName: 'IS 350', modelYear: '2026', displayModelDescription: '2026 Lexus IS 350 F SPORT',
    color: 'Cloudburst Gray', fuelType: 'G', grade: 'F SPORT', modelCode: '9510',
    image: 'https://delivery.vcr.assetscs.toyota.com/adobe/assets/urn:aaid:aem:06327492-1484-4909-af33-b7c14b21edda/as/image.png?size=700,700',
    extendedCapabilities: {
      doorLockUnlockCapable: true, remoteEngineStartStop: true, trunkLockUnlockCapable: true,
      hornCapable: true, buzzerCapable: true, hazardCapable: true, lightsCapable: true,
    },
  }],
});

function status(at: number): Json {
  settle(at);
  car.reportedAt ||= at - 90_000;
  const values = (...found: string[]): Json[] => found.map(value => ({ value, status: 0 }));
  const door = (section: string): Json => ({ section, values: values('Closed', car.locked ? 'Locked' : 'Unlocked') });
  const section = (name: string, value: string): Json => ({ section: name, values: values(value) });
  return { payload: { status: {
    occurrenceDate: iso(car.reportedAt),
    cautionOverallCount: 0,
    latitude: 37.334606,
    longitude: -122.009102,
    telemetry: { fugage: { value: 62, unit: '%' }, rage: { value: 214, unit: 'Mile' }, odo: { value: 12482, unit: 'Mile' } },
    vehicleStatus: [
      { category: 'Driver Side', sections: [door('Door'), door('Rear Door'), section('Window', 'Closed'), section('Rear Window', 'Closed')] },
      { category: 'Passenger Side', sections: [door('Door'), door('Rear Door'), section('Window', 'Open'), section('Rear Window', 'Closed')] },
      { category: 'Other', sections: [section('Moonroof', 'Closed'), section('Trunk', car.trunkOpen ? 'Open' : 'Closed'), section('Hood', 'Closed')] },
      { category: 'Trip Details', sections: [section('Trip A', '272.1 miles'), section('Trip B', '735.1 miles')] },
    ],
  } } };
}

const pressure = (value: number): Json => ({ value, unit: 'psi', displayLowTirePressureWarning: value < 33 });
const tires = { payload: { tirePressureStatus: 'Normal', flTirePressure: pressure(36), frTirePressure: pressure(36), rlTirePressure: pressure(35), rrTirePressure: pressure(32) } };

const spec = {
  payload: {
    vehicleSpecifications: { dataItems: [
      { dataName: 'Transmission', dataValue: '8-Speed Automatic' },
      { dataName: 'Drive Type', dataValue: 'RWD' },
      { dataName: 'Grade', dataValue: 'F SPORT' },
    ] },
    additionalDetails: { dataItems: [
      { dataName: 'Date of First Use', dataValue: 'April 1, 2026' },
      { dataName: 'Order Date', dataValue: '03/2026' },
    ] },
  },
};

const subscriptions = {
  payload: {
    paidSubscriptions: [{ displayProductName: 'Remote Connect', status: 'ACTIVE', subscriptionEndDate: '2028-04-01' }],
    trialSubscriptions: [{ displayProductName: 'Drive Connect', status: 'ACTIVE', subscriptionEndDate: '2027-04-01' }],
    complimentarySubscriptions: [{ displayProductName: 'Service Connect', status: 'ACTIVE', subscriptionEndDate: '2036-04-01' }],
  },
};

// --- Sign-in ---------------------------------------------------------------------

const input = (value: unknown): Json[] => [{ name: 'IDToken1', value }];
const prompt = (value: string): Json => ({ name: 'prompt', value });
const username = [{ type: 'NameCallback', output: [prompt('User Name')], input: input('') }];
const password = [{ type: 'PasswordCallback', output: [prompt('Password')], input: input('') }];
const choice = [{
  type: 'ChoiceCallback',
  output: [prompt('How would you like to receive your code?'), { name: 'choices', value: ['Email', 'Text message'] }, { name: 'defaultChoice', value: 0 }],
  input: input(0),
}];
const code = [{ type: 'TextInputCallback', output: [prompt('Enter the verification code we sent you.'), { name: 'value', value: '' }], input: input('') }];

// The step rides in the tree's `authId`, as Lexus's own does
const step = (authId: string, callbacks: Json[]): Reply => reply(200, { authId, callbacks });
const wrongPassword = (): Reply => reply(401, { message: 'The email or password you entered is incorrect.' });

// Take any email and password, but "wrong" as a rejected one, and only the right password for App Review's account
function authenticate(posted: Json): Reply {
  const answer = record(list(record(list(posted.callbacks)[0]).input)[0]).value;
  switch (posted.authId) {
    case 'demo-username': {
      const isReview = String(answer ?? '').trim().toLowerCase() === 'demo@example.com';
      return step(isReview ? 'demo-review-password' : 'demo-password', password);
    }
    case 'demo-review-password':
      return answer === 'demo' ? reply(200, { tokenId: 'demo-sso-token' }) : wrongPassword();
    case 'demo-password':
      return answer === 'wrong' ? wrongPassword() : reply(200, { tokenId: 'demo-sso-token' });
    default:
      return step('demo-username', username);
  }
}

/** Developer Tools → Login Flow: where each walk through the sign-in screens succeeds or fails */
export const PREVIEW_SCENARIOS = ['success-multi', 'success-single', 'wrong-password', 'wrong-code', 'network-error'] as const;
export type PreviewScenario = (typeof PREVIEW_SCENARIOS)[number];

export const previewFetch = (scenario: PreviewScenario): Send => async (url, request) => {
  await wait(PREVIEW_LATENCY_MS);
  if (scenario === 'network-error') {
    throw new TypeError('The Internet connection appears to be offline.');
  }
  const signIn = await identity(url, request, 0);
  if (signIn) {
    return signIn;
  }
  switch (record(parse(request.body ?? '')).authId) {
    case 'preview-username':
      return step('preview-password', password);
    case 'preview-password':
      if (scenario === 'wrong-password') {
        return wrongPassword();
      }
      return scenario === 'success-single' ? step('preview-otp', code) : step('preview-choice', choice);
    case 'preview-choice':
      return step('preview-otp', code);
    case 'preview-otp':
      return scenario === 'wrong-code'
        ? reply(401, { message: 'That verification code is incorrect or has expired.' })
        : reply(200, { tokenId: 'preview-sso-token' });
    default:
      return step('preview-username', username);
  }
};

// The realm's OAuth side: null for a request that is not its own. `at` dates the token replies, by which the client
// checks an ID token's lifetime; 0 leaves the date out.
async function identity(url: string, request: Request, at: number): Promise<Reply | null> {
  const { pathname: path } = new URL(url), form = new URLSearchParams(request.body);
  if (path.endsWith('/authorize')) {
    const back = new URL(form.get('redirect_uri') ?? '');
    // The code carries the nonce that the ID token must repeat
    back.searchParams.set('code', form.get('nonce') ?? '');
    back.searchParams.set('state', form.get('state') ?? '');
    return { ...reply(302, ''), headers: { location: back.toString() } };
  }
  if (path.endsWith('/token/revoke')) {
    return reply(200, {});
  }
  if (!path.endsWith('/access_token')) {
    return null;
  }
  if (form.get('grant_type') === 'authorization_code') {
    return tokens(url, form, at, `${crypto.randomUUID().slice(0, 8)}-1`, { nonce: form.get('code') });
  }
  await wait(ROUND_TRIP_MS);
  // Lexus rotates refresh tokens and takes each once, so number each one after the one it replaces, and refuse an earlier
  // one. A launch begins without knowing which came last.
  const [, chain = '', sent] = /^demo-refresh-(.+)-(\d+)$/.exec(form.get('refresh_token') ?? '') ?? [], count = Number(sent);
  if (chain === server.renewed.chain && count < server.renewed.count) {
    return reply(400, { error: 'invalid_grant' });
  }
  server.renewed = { chain, count: count + 1 };
  return tokens(url, form, at + ROUND_TRIP_MS, `${chain}-${count + 1}`);
}

function tokens(url: string, form: URLSearchParams, at: number, name: string, claims: Json = {}): Reply {
  const iat = Math.floor(at / 1000), jwt = (part: Json): string => toBase64url(JSON.stringify(part));
  const idToken = { iss: url.slice(0, url.lastIndexOf('/access_token')), sub: 'demo-user', aud: form.get('client_id'), iat, exp: iat + ACCESS_MS / 1000, ...claims, extension_tmsguid: 'demo-guid' };
  return {
    ...reply(200, {
      // The access token says when it was issued, so that one kept by an earlier launch expires too
      access_token: `demo-access-${name}.${Math.floor(at)}`,
      refresh_token: `demo-refresh-${name}`,
      token_type: 'Bearer',
      expires_in: ACCESS_MS / 1000,
      id_token: `${jwt({ alg: 'none' })}.${jwt(idToken)}.`,
    }),
    headers: at ? { date: new Date(at).toUTCString() } : {},
  };
}

function isExpired(authorization = ''): boolean {
  const since = /^Bearer demo-access-.+\.(\d+)$/.exec(authorization)?.[1];
  return since !== undefined && turn.latestAt - Number(since) >= ACCESS_MS;
}

const reply = (status: number, body: unknown): Reply => ({ status, headers: {}, body: JSON.stringify(body) });
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

async function wait(ms: number): Promise<void> {
  await host.native({ op: 'wait', ms }).catch(() => undefined);
}
