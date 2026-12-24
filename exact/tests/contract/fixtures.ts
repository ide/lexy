// What the app's sources answer in the Contract tests, by the names that their `answer source` lines use. The types are
// those that Exact makes from the app's Contract, so a change to a shape fails the typecheck here.
import type { Result, Source } from '../../lexy/app.contract.d.ts';

type Answers = { [Name in Source]?: Record<string, Result<Name>> };

/** When each test launches the app, which its `epoch` line repeats */
const LAUNCH = 1_800_000_000_000;
const SECOND = 1000;
const HOUR = 3_600_000;

const done = { ok: true, status: 200, error: '' };
const unavailable = { ok: false, status: 503, error: 'Service Unavailable' };

const car: Result<'garage'>['car'] = {
  vin: 'VIN1', brand: 'L', generation: '21MM', region: 'US', asiCode: '', hwType: '', nickName: 'My Lexus', modelName: 'IS 350',
  modelYear: '2026', description: '', color: '', image: '', fuelType: 'G', grade: 'F SPORT', modelCode: '',
  capabilities: ['doorLockUnlockCapable', 'remoteEngineStartStop', 'trunkLockUnlockCapable', 'hazardCapable'],
};
const noCar: Result<'garage'>['car'] = {
  vin: '', brand: '', generation: '', region: '', asiCode: '', hwType: '', nickName: '', modelName: '', modelYear: '', description: '',
  color: '', image: '', fuelType: '', grade: '', modelCode: '', capabilities: [],
};

// Each answer says that this launch asked for it
const garage: Result<'garage'> = { ...done, car, carCount: 1, askedMs: LAUNCH };
const withoutCar = { car: noCar, carCount: 0 };

/** A status whose doors are locked or not, which the car reported and Lexy read that many seconds after the launch */
function status(lock: 'Locked' | 'Unlocked', { reported, read }: { reported: number; read: number }): Result<'status'> {
  const at = LAUNCH + reported * SECOND;
  return {
    ...done, occurredMs: at, fetchedMs: LAUNCH + read * SECOND, askedMs: LAUNCH + read * SECOND,
    fuel: 62, range: 214, rangeUnit: 'Mile', odometer: 12482, odometerUnit: 'Mile', caution: 0, latitude: 37.33, longitude: -122.01, tripA: 272.1, tripB: 735.1,
    sections: [{ category: 'Driver Side', section: 'Door', values: ['Closed', lock], at }], closuresStaleMs: 0,
  };
}

const noStatus: Result<'status'> = {
  ok: false, status: 0, error: '', occurredMs: 0, fetchedMs: 0, fuel: 0, range: 0, rangeUnit: '', odometer: 0, odometerUnit: '', caution: 0,
  latitude: 0, longitude: 0, tripA: 0, tripB: 0, sections: [], closuresStaleMs: 0, askedMs: LAUNCH,
};

const engine = (state: string, readAfter = 0): Result<'engine'> => ({ ok: state !== '', status: state, startedMs: 0, timer: 0, fetchedMs: LAUNCH + readAfter * SECOND });

const climate: Result<'climate'> = {
  ok: true, raw: '{}', on: true, temperature: 72, unit: 'F', min: 65, max: 85, step: 1, front: true, frontEnabled: false, rear: true, rearEnabled: false,
};
const noClimate: Result<'climate'> = { ...climate, ok: false, raw: '', on: false, temperature: 0, min: 0, max: 0, front: false, rear: false };

const nothingSaved: Result<'savedVehicle'> = {
  garage: { ok: false, status: 0, error: '', ...withoutCar, askedMs: 0 },
  status: { ...noStatus, askedMs: 0 },
  tires: { ok: false, status: '', unit: '', tires: [] },
  engine: engine(''),
  spec: { ok: false, items: [] },
  services: { ok: false, items: [] },
  climate: noClimate,
};

const accepted = (command: string): Result<'command'> => ({ ...done, command, returnCode: '000000', at: LAUNCH });

// The attempt is the number of times that the test has pressed Sign In, which a late reply does not have
const step = (type: string): Result<'authStart'> => ({ attempt: 1, ...done, raw: '{}', done: false, types: [type], prompts: [], asksCode: false, choices: [] });
const refusedStep = (status: number): Result<'authStart'> => ({ ...step(''), ok: false, status, types: [] });

const report: Result<'submitFeedback'> = { ok: true, delivered: true, reportId: 'LX-1234', deviceId: 'device', preview: '{"report":1}', error: '' };

export const answers = {
  authAnswer: {
    askPassword: step('PasswordCallback'),
    unknownAccount: step('TextOutputCallback'),
    refused: refusedStep(401),
    limited: refusedStep(429),
  },
  authStart: { askEmail: step('NameCallback'), offline: refusedStep(0), unreadable: step('Other'), late: { ...step('NameCallback'), attempt: 0 } },
  climate: { on: climate, unavailable: noClimate },
  clearObserved: { done: { ok: true, clearedAt: 1 }, failed: { ok: false, clearedAt: 0 } },
  command: {
    lock: accepted('door-lock'),
    unlock: accepted('door-unlock'),
    start: accepted('engine-start'),
    stop: accepted('engine-stop'),
    hazards: accepted('hazard-on'),
    refused: { ...unavailable, command: 'door-lock', returnCode: '', at: LAUNCH },
    undelivered: { ...accepted('door-lock'), returnCode: 'ONE-GLOBAL-RS-10000' },
  },
  copyReport: { done: { ok: true, error: '' } },
  developerMode: { off: { on: false, clearedAt: 0, device: 'iPhone' }, on: { on: true, clearedAt: 0, device: 'iPhone' } },
  diagnosticPreview: {
    some: { ok: true, deviceId: 'device', defaultCar: '2026 Lexus IS 350 F SPORT', preview: '{"preview":1}' },
    failed: { ok: false, deviceId: '', defaultCar: '', preview: '' },
  },
  engine: { stopped: engine('0'), running: engine('1', 60), runningBefore: engine('1', -60), stoppedAfter: engine('0', 600), otherAfter: engine('2', 600), unavailable: engine('') },
  feel: { done: { ok: true, error: '' } },
  flushReports: { done: true },
  garage: {
    usual: garage,
    renamed: { ...garage, car: { ...car, nickName: 'Road Trip' } },
    none: { ...garage, ...withoutCar },
    failed: { ...garage, ...unavailable },
    failedWithoutCar: { ...garage, ...unavailable, ...withoutCar },
    refused: { ...garage, ok: false, status: 401, error: 'Lexus rejected the session', ...withoutCar },
    forbidden: { ...garage, ok: false, status: 403, error: 'Forbidden', ...withoutCar },
    malformed: { ...garage, ok: false, status: 422, error: '', ...withoutCar },
    offline: { ...garage, ok: false, status: 0, error: 'Couldn’t reach Lexus: https://onecdn.telematicsct.com did not answer.', ...withoutCar },
    unreadable: { ...garage, ok: false, status: 0, error: 'The answer was empty', ...withoutCar },
  },
  launchLink: { done: { ok: true, error: '' }, failed: { ok: false, error: 'The device could not open this link.' } },
  logVehicleState: { done },
  mapsApp: {
    appleOnly: { provider: '', apple: true, google: false, waze: false },
    two: { provider: '', apple: true, google: true, waze: false },
    google: { provider: 'google', apple: true, google: true, waze: false },
  },
  observed: {
    nothing: { ok: true, session: 'one', launch: '', latest: [], metrics: [], summary: [] },
    failed: { ok: false, session: '', launch: '', latest: [], metrics: [], summary: [] },
  },
  openMaps: { done: { ok: true, error: '' }, failed: { ok: false, error: 'The app didn’t open.' } },
  address: { street: { line: '1 Infinite Loop' } },
  prime: { done: { ...done, at: LAUNCH } },
  rename: { done, refused: { ok: false, status: 400, error: '' }, failed: unavailable },
  savedVehicle: {
    usual: { ...nothingSaved, garage: { ...garage, askedMs: 0 }, status: status('Locked', { reported: -90, read: -60 }), engine: engine('0'), climate },
    nothing: nothingSaved,
  },
  services: { none: { ok: true, items: [] }, paid: { ok: true, items: [{ bucket: 'paid', name: 'Drive Connect', status: 'Active', endMs: 0 }] } },
  session: {
    signedIn: { signedIn: true, demo: false, expiresAt: LAUNCH + HOUR, status: 200, error: '' },
    signedOut: { signedIn: false, demo: false, expiresAt: 0, status: 401, error: '' },
    demoSignedOut: { signedIn: false, demo: true, expiresAt: 0, status: 401, error: '' },
    ended: { signedIn: false, demo: false, expiresAt: 0, status: 401, error: 'The provider ended the session. Sign in again.' },
  },
  setClimate: { off: { ...climate, on: false }, refused: noClimate },
  setDeveloperMode: { done, failed: { ok: false, status: 0, error: 'Check available storage.' } },
  setMapsApp: { google: { provider: 'google', apple: true, google: true, waze: false } },
  signOut: { done },
  spec: { some: { ok: true, items: [{ name: 'Drive Type', value: 'RWD' }] } },
  status: {
    locked: status('Locked', { reported: -90, read: 0 }),
    // Read after a command, of what the car reported before it
    lockedReread: status('Locked', { reported: -90, read: 600 }),
    lockedAgain: status('Locked', { reported: 500, read: 600 }),
    unlocked: status('Unlocked', { reported: 500, read: 600 }),
    // Asked before the command was accepted
    unlockedEarlier: status('Unlocked', { reported: -90, read: -1 }),
    unlockedReread: status('Unlocked', { reported: -90, read: 600 }),
    // What Lexus answers for a car that has not reported since it was added
    neverReported: { ...noStatus, status: 400 },
    failed: { ...status('Locked', { reported: -90, read: -60 }), status: 503, error: 'Service Unavailable', askedMs: LAUNCH },
    refused: { ...status('Locked', { reported: -90, read: -60 }), status: 401, error: 'Lexus rejected the session', askedMs: LAUNCH },
  },
  submitFeedback: { sent: report, kept: { ...report, delivered: false }, failed: { ...report, ok: false, delivered: false, reportId: '', error: 'Lexy couldn’t save the report.' } },
  tires: { usual: { ok: true, status: 'Normal', unit: 'psi', tires: [{ position: 'flTirePressure', value: 36, low: false }] }, unavailable: { ok: false, status: '', unit: '', tires: [] } },
  useDemo: { done },
  wallClock: { launch: LAUNCH },
} satisfies Answers;

type Chosen = { [Name in keyof typeof answers]: keyof (typeof answers)[Name] };

const usual: Partial<Chosen> = {
  address: 'street', authAnswer: 'askPassword', authStart: 'askEmail', climate: 'on', command: 'lock',
  copyReport: 'done', developerMode: 'off', diagnosticPreview: 'some', engine: 'stopped', feel: 'done', flushReports: 'done', garage: 'usual',
  launchLink: 'done', logVehicleState: 'done', mapsApp: 'appleOnly', observed: 'nothing', openMaps: 'done', prime: 'done', rename: 'done', savedVehicle: 'usual',
  services: 'none', session: 'signedIn', setClimate: 'off', setDeveloperMode: 'done', setMapsApp: 'google', signOut: 'done', spec: 'some', status: 'locked',
  submitFeedback: 'sent', tires: 'usual', useDemo: 'done', wallClock: 'launch',
};

/** What every source answers from the launch on, for a file's `answer sources` line */
export const launches = {
  /** A person who returns to the car as the last launch left it */
  signedIn: usual,
  /** The first launch after an install */
  signedOut: { ...usual, session: 'signedOut', savedVehicle: 'nothing' },
} satisfies Record<string, Partial<Chosen>>;
