// Problem reports: when one files itself, what a person may send, and how the queue rides out a server that is down
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Result } from '../../lexy/app.contract.d.ts';
import type { EndpointSnapshot, Report } from '../../lexy/diagnostics';
import type { Json } from '../../lexy/wire';
import { Phone, reply, telemetry, type Answer, type Car } from './support';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const VERSIONS = ['1.0.1 (95)', 'exact-test'] as const;

/** Lexy's own server, which takes every report from whoever has its guest token */
class Reporter {
  isUp = true;
  token = 'guest-1';
  refusal = 401;
  guests = 0;
  readonly taken: (Report & { idempotencyKey: string })[] = [];
  /** Answers a report in place of taking it */
  answer?: Answer;

  constructor(phone: Phone) {
    phone.elsewhere = ({ path, method, headers: { Authorization, ...headers }, body }) => {
      if (!this.isUp) {
        return 'no reply';
      }
      assert.deepEqual([method, headers], ['POST', { Accept: 'application/json', 'Content-Type': 'application/json' }]);
      if (path === '/auth/guest') {
        assert.equal(Authorization, undefined);
        this.guests++;
        return reply(200, { bearer_token: this.token });
      }
      assert.equal(path, '/v1/op/submitReport');
      if (Authorization !== `Bearer ${this.token}`) {
        return reply(this.refusal, '');
      }
      if (this.answer) {
        return this.answer;
      }
      this.taken.push(JSON.parse(body!));
      return reply(200, { accepted: true });
    };
  }
}

async function ready(): Promise<{ phone: Phone; car: Car; server: Reporter }> {
  const phone = new Phone(), car = await phone.withCar({ modelYear: '2025', modelName: 'bZ4X', brand: 'T' });
  return { phone, car, server: new Reporter(phone) };
}

const queued = (phone: Phone): string[] => phone.rows('SELECT id FROM report_outbox ORDER BY created_at').map(([id]) => String(id));
const flush = (phone: Phone): Promise<boolean> => phone.ask('flushReports', ...VERSIONS, phone.now);
const send = (phone: Phone, note = 'Charge missing'): Promise<Result<'submitFeedback'>> =>
  phone.ask('submitFeedback', 'car-data', note, '2025 Toyota bZ4X', 'status', 'Couldn’t refresh', true, ...VERSIONS, phone.now);
const preview = (phone: Phone): Promise<Result<'diagnosticPreview'>> =>
  phone.ask('diagnosticPreview', 'car-data', 'status', 'Couldn’t refresh', true, ...VERSIONS, phone.now, 0);
const read = (phone: Phone, car: Car): Promise<Result<'status'>> => phone.ask('status', car.vin, car, 1, phone.now);

// --- What the phone remembers of its calls

test('the trace says what each call was, and how it went', async () => {
  const { phone, car } = await ready();
  Object.assign(phone.lexus.payloads, { pressure: { tirePressureStatus: 'Normal', flTirePressure: { value: 35 } }, 'engine-status': { status: '0' }, 'climate-settings': { settingsOn: true } });
  const { raw } = await phone.ask('climate', car.vin, car, 0, phone.now);
  const calls = async (): Promise<void> => {
    await phone.ask('garage', true, 1, phone.now);
    await read(phone, car);
    await phone.ask('tires', car.vin, car, 0, phone.now);
    await phone.ask('engine', car.vin, car, 0, phone.now);
    await phone.ask('climate', car.vin, car, 0, phone.now);
    await phone.ask('spec', car.vin, car, phone.now);
    await phone.ask('services', car.vin, car, phone.now);
    await phone.ask('prime', car, phone.now, true);
    await phone.ask('command', car, 'door-lock', phone.now);
    await phone.ask('rename', car, 'Road Trip', phone.now);
    await phone.ask('setClimate', car, raw, false, 68, false, false, phone.now);
    await phone.signIn();
  };
  const API = 'https://onecdn.telematicsct.com', LOGIN = 'https://login.lexusdriverslogin.com', REALM = 'realms/root/realms/tmna-native';
  const traced = async (): Promise<unknown[][]> => {
    phone.database.exec('DELETE FROM diag_trace');
    await calls();
    return phone.rows('SELECT endpoint, method, kind, status, detail FROM diag_trace ORDER BY id');
  };
  const rows = (kind: string, status: number, details: string[]): unknown[][] => [
    [`${API}/oneapi/v2/vehicle/guid`, 'GET'], [`${API}/v1/remote/route/status`, 'GET'], [`${API}/oneapi/v1/telemetry/tires/pressure`, 'GET'], [`${API}/v1/remote/route/engine-status`, 'GET'],
    [`${API}/v1/remote/route/climate-settings`, 'GET'], [`${API}/oneapi/v1/vehicle/vehicle-spec`, 'GET'], [`${API}/oneapi/v3/vehicle-subscriptions`, 'GET'],
    [`${API}/v1/remote/route/refresh-status`, 'POST'], [`${API}/v1/remote/route/command`, 'POST'],
    [`${API}/oneapi/v1/vehicle-association/vehicle`, 'PUT'], [`${API}/v1/remote/route/climate-settings`, 'PUT'],
    [`${LOGIN}/json/${REALM}/authenticate`, 'POST'], [`${LOGIN}/oauth2/${REALM}/access_token`, 'POST'],
  ].slice(0, details.length).map((call, i) => [...call, kind, status, details[i]]);
  assert.deepEqual(await traced(), rows('api-ok', 200, [
    'cars=1', 'sections=0', 'tires=1', 'status=0', 'on=true', 'items=0', 'items=0', 'refresh=true',
    'cmd=door-lock returnCode=none', 'rename-ok', 'on=false temp=68', 'step=start types=', 'oauth-exchange',
  ]));
  assert.deepEqual(queued(phone), [], 'a success was reported as a problem');
  const snapshots = (): Promise<EndpointSnapshot[]> => preview(phone).then(({ preview: shown }) => JSON.parse(shown).snapshots);
  assert((await snapshots()).every(({ ok, failAt }) => ok && failAt === 0));

  phone.lexus.instead = () => reply(503, { message: 'Busy' });
  phone.lexus.tree = () => reply(503, { message: 'Busy' });
  assert.deepEqual(await traced(), rows('api-error', 503, [
    'garage-read', 'status-read', 'tires-read', 'engine-read', 'climate-read', 'spec-read', 'services-read', 'refresh-status', 'cmd=door-lock', 'rename-failed', 'climate-write-failed', 'step=start',
  ]));
  const status = async (): Promise<unknown[]> => {
    const { ok, failStatus, failError, failPayload, payload } = (await snapshots()).find(({ endpoint }) => endpoint === 'status')!;
    return [ok, failStatus, failError, failPayload, payload !== null];
  };
  assert.deepEqual(await status(), [false, 503, 'Busy', { message: 'Busy' }, true], 'the last success stays beside the failure');
  assert.equal((await snapshots()).length, 13);
  phone.lexus.instead = () => 'no reply';
  await read(phone, car);
  assert.deepEqual((await status()).toSpliced(2, 1), [false, 0, { message: 'Busy' }, true], 'and the last failure that said something');
});

test('a sign-in that fails at the end is reported, unless Lexus was out of reach', async () => {
  const { phone, server } = await ready();
  phone.lexus.tokens.push('no reply', reply(400, { error: 'invalid_grant' }));
  await phone.signIn();
  assert.deepEqual(queued(phone), []);
  await phone.signIn();
  await flush(phone);
  assert.deepEqual(server.taken.map(({ category, error_summary: summary }) => [category, summary]), [['sign-in', 'auth-finish (HTTP 400): The provider refused (invalid_grant).']]);
});

// --- Reports that file themselves

test('an electric car\'s status, which Lexy does not expect, files one report a day', async () => {
  const { phone, car, server } = await ready();
  await flush(phone);
  phone.native = async () => ({ model: 'iPhone', osVersion: 'iOS 27.1', hardwareId: 'iPhone18,2', locale: 'en_US', timezone: 'UTC' });
  phone.lexus.payloads.status = { status: { occurrenceDate: '2026-12-14T20:00:00Z', latitude: 37.3, vehicleStatus: [], telemetry: { ...telemetry(62), fugage: undefined, evBattery: { value: 78 } } } };
  for (let i = 0; i < 3; i++) {
    assert.match((await read(phone, car)).error, /incomplete status snapshot/);
    phone.now += MINUTE;
  }
  assert.equal(queued(phone).length, 1);
  await flush(phone);
  const [{ trigger, category, fingerprint, error_summary: summary, snapshots_json: snapshots, meta_json: meta, app_version: version }] = server.taken;
  assert.deepEqual([trigger, category, version], ['auto', 'decode-error', VERSIONS[0]]);
  assert.match(fingerprint, /^decode-error:status:200:lexus-returned-an-incomplete/);
  assert.equal(summary, 'status (HTTP 200): Lexus returned an incomplete status snapshot. Try again.');
  assert(snapshots.includes('evBattery'), 'the reply that failed is what the report is for');
  assert.deepEqual([JSON.parse(meta).device.hardwareId, JSON.parse(meta).app.exactVersion], ['iPhone18,2', VERSIONS[1]]);
  phone.now += DAY;
  await read(phone, car);
  assert.equal(queued(phone).length, 1);
});

test('only what someone could fix is reported', async () => {
  const { phone, car } = await ready();
  phone.lexus.instead = () => 'no reply';
  await read(phone, car);
  assert.deepEqual(queued(phone), [], 'the phone being offline is no one\'s to fix');
  phone.lexus.instead = () => undefined;
  for (const [status, isReported] of [[401, false], [408, false], [400, true], [403, true], [404, true], [429, true], [500, true]] as const) {
    const before = queued(phone).length;
    phone.lexus.tree = () => reply(status, { message: 'No' });
    await phone.ask('authStart', 1, '');
    assert.equal(queued(phone).length - before, isReported ? 1 : 0, `a sign-in step answered ${status}`);
  }
  // Nor is the demo's own server
  await phone.ask('useDemo', true);
  await phone.signIn();
  await phone.ask('setDemoFailures', true);
  const before = queued(phone).length;
  await phone.ask('command', car, 'door-lock', phone.now);
  assert.equal(queued(phone).length, before);
});

test('a reading that Lexus leaves incomplete is reported by what it lacks', async () => {
  const { phone, car } = await ready();
  Object.assign(phone.lexus.payloads, { pressure: { tirePressureStatus: 'Normal' }, 'engine-status': { status: '9' }, 'climate-settings': { temperature: 72 } });
  await phone.ask('tires', car.vin, car, 0, phone.now);
  await phone.ask('engine', car.vin, car, 0, phone.now);
  await phone.ask('climate', car.vin, car, 0, phone.now);
  const reports = phone.rows('SELECT payload FROM report_outbox').map(([payload]) => JSON.parse(String(payload)));
  assert.deepEqual(reports.map(({ category, error_summary: summary }) => [category, summary]).sort(), [
    ['decode-error', 'climate (HTTP 200): Lexus returned incomplete climate settings. Try again.'],
    ['decode-error', 'engine (HTTP 200): Lexus returned an unknown engine status. Try refreshing the vehicle.'],
    ['decode-error', 'tires (HTTP 200): Lexus returned incomplete tire pressures. Try refreshing the vehicle.'],
  ]);
});

test('so many reports a day file themselves, whatever goes wrong', async () => {
  const { phone, car } = await ready();
  for (let status = 500; status < 510; status++) {
    phone.lexus.instead = () => reply(status, '');
    await read(phone, car);
  }
  assert.equal(queued(phone).length, 8);
  const [[payload]] = phone.rows('SELECT payload FROM report_outbox ORDER BY created_at LIMIT 1'), { category, error_summary: summary } = JSON.parse(String(payload));
  assert.deepEqual([category, summary], ['api-error', 'status (HTTP 500): failed']);
  phone.now += DAY + 1;
  await read(phone, car);
  assert.equal(queued(phone).length, 9);
});

test('a command that Lexus refuses in a reply that says it succeeded is reported', async () => {
  const { phone, car, server } = await ready();
  phone.lexus.payloads.command = { returnCode: 'ONE-RES-10001' };
  await phone.ask('command', car, 'door-lock', phone.now);
  await flush(phone);
  assert.deepEqual([server.taken[0].category, server.taken[0].error_summary], ['command-error', 'command:door-lock (HTTP 200): Remote command door-lock returned ONE-RES-10001']);
  const { snapshots } = JSON.parse((await preview(phone)).preview);
  assert.deepEqual(snapshots.filter(({ endpoint }: Json) => endpoint === 'command').map(({ ok, failError }: Json) => [ok, failError]), [[false, 'returnCode=ONE-RES-10001']]);
});

// --- Reports that people send

test('a preview shows what would be sent, without what identifies the person', async () => {
  const { phone, car } = await ready();
  await read(phone, car);
  phone.native = () => Promise.reject(new Error('UIKit does not say'));
  const { ok, defaultCar, deviceId, preview: shown } = await preview(phone);
  assert.deepEqual([ok, defaultCar, /^[0-9a-f-]{36}$/.test(deviceId)], [true, '2025 Toyota bZ4X', true]);
  const { trace, snapshots, meta } = JSON.parse(shown);
  assert.deepEqual(meta.app, { version: VERSIONS[0], exactVersion: VERSIONS[1], demo: false, signedIn: true, route: 'status', warning: 'Couldn’t refresh', online: true, visibility: 'visible' });
  assert.deepEqual(meta.device, { model: 'iPhone', hardwareId: '', osVersion: '', locale: '', timezone: '' });
  assert.equal(snapshots.find(({ endpoint }: Json) => endpoint === 'auth').payload.hasTokenId, true);
  assert.deepEqual([trace.trace.map(({ kind }: Json) => kind), trace.session[0].kind], [['api-ok', 'api-ok', 'api-ok', 'api-ok'], 'signed in']);
  for (const secret of ['guid-1', 'access-1', 'refresh-1', 'sso-token', 'My Lexus']) {
    assert(!shown.includes(secret), `the preview holds ${secret}`);
  }
  await phone.ask('signOut', phone.now);
  assert.equal((await preview(phone)).deviceId, deviceId, 'the phone keeps its random name through a sign-out');
  assert.deepEqual(await phone.ask('diagnosticPreview', 'car-data', '', '', true, '', '', NaN, 0), { ok: false, deviceId: '', defaultCar: '', preview: '' });
});

test('a report goes back a day, or to this launch when that is older', async () => {
  const { phone } = await ready(), insert = phone.database.prepare("INSERT INTO session_log (at, kind, detail) VALUES (?, 'refreshed', ?)");
  phone.now += 50 * HOUR;
  for (const age of [40, 30, 12, 1]) {
    insert.run(phone.now - age * HOUR, `${age}`);
  }
  for (const [launched, ages] of [[2, ['1', '12']], [36, ['1', '12', '30']]] as const) {
    await phone.ask('session', phone.now - launched * HOUR);
    const { trace } = JSON.parse((await preview(phone)).preview);
    assert.deepEqual(trace.session.filter(({ kind }: Json) => kind === 'refreshed').map(({ detail }: Json) => detail), ages);
  }
  // A background refresh can come before the session is asked for, in a launch of its own
  const shown = async (): Promise<number> => JSON.parse((await preview(phone)).preview).trace.session.filter(({ kind }: Json) => kind === 'refreshed').length;
  phone.relaunch();
  assert.equal(await shown(), 3);
  phone.isFull = () => true;
  await phone.ask('session', phone.now - HOUR);
  assert.equal(await shown(), 2);
  phone.isFull = () => false;
  phone.database.exec("DELETE FROM choices WHERE key = 'launch-at'");
  phone.relaunch();
  assert.equal(await shown(), 2, 'without a launch to go by, a day is enough');
});

test('a report that a person sends is delivered at once, or waits', async () => {
  const { phone, server } = await ready();
  const sent = await send(phone);
  assert.deepEqual([sent.ok, sent.delivered, sent.error, queued(phone)], [true, true, '', []]);
  const [{ id, idempotencyKey, trigger, user_note: note, user_car: car, device_id: device }] = server.taken;
  assert.deepEqual([id, idempotencyKey, trigger, note, car, device], [sent.reportId, sent.reportId, 'user', 'Charge missing', '2025 Toyota bZ4X', sent.deviceId]);
  server.answer = reply(200, { code: 'DUPLICATE_REPORT' });
  assert.deepEqual([(await send(phone)).delivered, queued(phone)], [true, []]);
  server.answer = undefined;
  server.isUp = false;
  const waiting = await send(phone);
  assert.deepEqual([waiting.ok, waiting.delivered, queued(phone)], [true, false, [waiting.reportId]]);
  const broken = await phone.ask('submitFeedback', 'car-data', '', '', '', '', true, '', '', NaN);
  assert.deepEqual([broken.ok, broken.error !== ''], [false, true]);
});

test('a person can send so many reports an hour', async () => {
  const { phone } = await ready();
  for (let i = 0; i < 5; i++) {
    assert.equal((await send(phone)).ok, true);
    phone.now += MINUTE;
  }
  const { error, deviceId, ...refused } = await send(phone);
  assert.deepEqual([refused, /last hour/.test(error), deviceId !== ''], [{ ok: false, delivered: false, reportId: '', preview: '' }, true, true]);
  phone.now += 56 * MINUTE;
  assert.equal((await send(phone)).ok, true, 'the first one is over an hour ago');
});

// --- The queue

test('the queue waits longer after each failure, and starts over once a report is taken', async () => {
  const { phone, server } = await ready();
  server.isUp = false;
  await send(phone);
  phone.now++;
  await send(phone);
  const attempts = async (): Promise<number> => {
    const before = phone.sent.length;
    assert.equal(await flush(phone), true);
    return phone.sent.length - before;
  };
  for (const wait of [5 * MINUTE, 15 * MINUTE, HOUR, 4 * HOUR, 4 * HOUR]) {
    assert.equal(await attempts(), 1, 'the second report asked a server that is down as well');
    phone.now += wait - 1;
    assert.equal(await attempts(), 0, `it asked again before ${wait / MINUTE} minutes were over`);
    phone.now += 1;
  }
  server.isUp = true;
  assert.equal(await flush(phone), true);
  assert.deepEqual([server.taken.length, queued(phone)], [2, []]);
  server.isUp = false;
  await send(phone);
  await attempts();
  phone.now += 5 * MINUTE;
  assert.equal(await attempts(), 1);
  server.isUp = true;
  phone.now += 15 * MINUTE;
  await flush(phone);
  assert.deepEqual(queued(phone), []);
});

test('a report that a person sends shows that the server is back, for those that wait as well', async () => {
  const { phone, server } = await ready();
  server.isUp = false;
  await send(phone);
  await flush(phone);
  await send(phone);
  server.isUp = true;
  assert.equal(await flush(phone), true);
  assert.equal(server.taken.length, 0, 'the server got no rest');
  await send(phone);
  await flush(phone);
  assert.equal(server.taken.length, 2, 'the rest went on');
});

test('the server says when to ask again, and which reports never to send again', async () => {
  for (const [answer, isKept] of [
    [reply(200, { code: 'DUPLICATE_REPORT' }), false], [reply(200, { accepted: false, code: 'INVALID' }), false], [reply(400, ''), false],
    [reply(200, { code: 'RATE_LIMIT' }), true], [reply(200, { reasonName: 'ADMIN_NOT_INITIALIZED' }), true], [reply(408, ''), true], [reply(429, ''), true], [reply(500, ''), true],
  ] as const) {
    const { phone, server } = await ready();
    server.isUp = false;
    await send(phone);
    server.isUp = true;
    server.answer = answer;
    await flush(phone);
    assert.equal(queued(phone).length, isKept ? 1 : 0, answer.body);
  }
  const { phone, server } = await ready();
  server.answer = reply(429, '', { 'retry-after': '1200' });
  await send(phone);
  await flush(phone);
  server.answer = undefined;
  phone.now += 20 * MINUTE - 1;
  await flush(phone);
  assert.equal(server.taken.length, 0);
  phone.now += 1;
  await flush(phone);
  assert.equal(server.taken.length, 1);
});

test('a full disk holds up no report, though nothing can note that it has gone', async () => {
  const { phone, server } = await ready();
  server.isUp = false;
  const { reportId } = await send(phone);
  // The server gets its rest even when the report's own attempts are not kept
  phone.isFull = ([{ sql }]) => sql.startsWith('UPDATE report_outbox');
  assert.equal(await flush(phone), true);
  const asked = phone.sent.length;
  await flush(phone);
  assert.equal(phone.sent.length, asked);
  phone.now += 5 * MINUTE;
  server.isUp = true;
  phone.isFull = () => true;
  for (const times of [1, 2]) {
    assert.equal(await flush(phone), true);
    assert.deepEqual(server.taken.map(({ id }) => id), Array(times).fill(reportId));
  }
  phone.isFull = () => false;
  await flush(phone);
  assert.deepEqual([server.taken.length, queued(phone)], [3, []]);
  // A report can be too large for a disk that still has room for the rest
  phone.isFull = ([{ sql }]) => sql.startsWith('INSERT OR REPLACE INTO report_outbox');
  assert.deepEqual([(await send(phone)).delivered, server.taken.length], [true, 4]);
});

test('a report is given up after so many attempts', async () => {
  const { phone, server } = await ready();
  server.isUp = false;
  await send(phone);
  for (let i = 0; i < 12; i++) {
    assert.equal(queued(phone).length, 1, `after ${i} attempts`);
    await flush(phone);
    phone.now += 4 * HOUR;
  }
  assert.deepEqual(queued(phone), []);
});

test('a few of the oldest reports go at a time, and a broken one goes nowhere', async () => {
  const { phone, server } = await ready();
  await flush(phone);
  const insert = phone.database.prepare("INSERT INTO report_outbox VALUES (?, ?, '', ?, 0, ?, ?)");
  ['a', 'b', 'c', 'd'].forEach((id, i) => insert.run(id, 'auto', i === 1 ? '{' : JSON.stringify({ id }), i === 2 ? phone.now + 1 : 0, i));
  await flush(phone);
  assert.deepEqual([server.taken.map(({ id }) => id), queued(phone)], [['a'], ['c', 'd']]);
});

test('a full queue drops what filed itself before what a person sent', async () => {
  const { phone, server } = await ready();
  await flush(phone);
  server.isUp = false;
  const insert = phone.database.prepare("INSERT INTO report_outbox VALUES (?, ?, '', '{}', 0, 0, ?)");
  const ids = Array.from({ length: 18 }, (_, i) => `${i}`);
  ids.forEach((id, i) => insert.run(id, id === '7' ? 'auto' : 'user', i));
  const sendAnother = async (): Promise<void> => {
    ids.push((await send(phone)).reportId);
  };
  await sendAnother();
  await sendAnother();
  assert.deepEqual(queued(phone), ids, 'one is gone before the queue is full');
  ids.splice(7, 1);
  await sendAnother();
  assert.deepEqual(queued(phone), ids);
  ids.shift();
  await sendAnother();
  assert.deepEqual(queued(phone), ids);
});

test('the guest token is kept, and replaced once the server refuses it', async () => {
  const { phone, server } = await ready();
  await send(phone);
  await send(phone);
  assert.equal(server.guests, 1);
  for (const [refusal, guests] of [[401, 2], [403, 3]]) {
    server.refusal = refusal;
    server.token = `guest-${guests}`;
    assert.deepEqual([(await send(phone)).delivered, server.guests], [true, guests]);
  }
  // Other servers name the token otherwise
  for (const body of [{ token: 't' }, { session: { token: 't' } }, {}]) {
    const other = await ready(), { elsewhere } = other.phone;
    other.server.token = 't';
    other.phone.elsewhere = request => (request.path === '/auth/guest' ? reply(200, body) : elsewhere(request));
    assert.equal((await send(other.phone)).delivered, 'token' in body || 'session' in body);
  }
  const refused = await ready(), { elsewhere } = refused.phone;
  refused.phone.elsewhere = request => (request.path === '/auth/guest' ? reply(500, '') : elsewhere(request));
  assert.equal((await send(refused.phone)).delivered, false);
  // One that was taken before is refused, and there is no other
  await refused.phone.ask('session', refused.phone.now);
  refused.phone.database.prepare("INSERT OR REPLACE INTO choices VALUES ('reports-guest-token', 'old')").run();
  assert.equal((await send(refused.phone)).delivered, false);
  assert.equal(queued(refused.phone).length, 2);
});

test('reports stop at a database that fails, and nothing else does', async () => {
  const { phone, car } = await ready();
  phone.database.exec('DROP TABLE report_outbox');
  assert.equal(await flush(phone), false);
  phone.lexus.instead = () => reply(500, 'x');
  assert.equal((await read(phone, car)).status, 500);
  phone.database.exec('DROP TABLE report_dedup');
  assert.equal((await phone.ask('command', car, 'door-lock', phone.now)).status, 500);
  phone.database.exec('DROP TABLE diag_trace');
  assert.equal((await preview(phone)).ok, true);
});
