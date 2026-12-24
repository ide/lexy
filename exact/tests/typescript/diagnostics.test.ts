// What a problem report may show: redaction by the name of a field and by the look of its text, and the server's limits
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import type { Result } from '../../lexy/app.contract.d.ts';
import {
  boundedJson, buildReport, defaultCarOf, fingerprintOf, formatReportPreview, maskVin, redactAuthNode, redactText, redactUrl, redactValue, sha256Hex,
  type EndpointSnapshot, type ReportContent, type TraceEntry,
} from '../../lexy/diagnostics';
import type { Json } from '../../lexy/wire';
import { NOW, Phone, telemetry } from './support';

const VIN = 'JTHBA1D25T5012345';

test('SHA-256 is the platform\'s', () => {
  for (const text of ['', 'abc', 'text 3', ...[55, 56, 64, 200].map(length => 'é'.repeat(length))]) {
    assert.equal(sha256Hex(text), createHash('sha256').update(text).digest('hex'), `${text.length} characters`);
  }
});

test('a VIN shows its maker and model year, and whether two are the same', () => {
  assert.match(maskVin(VIN), /^JTH••••••T \[[0-9a-f]{6}\]$/);
  assert.equal(maskVin(` ${VIN.toLowerCase()} `), maskVin(VIN));
  assert.notEqual(maskVin(VIN.replace(/5$/, '6')), maskVin(VIN));
  assert.match(maskVin('VIN1'), /^\[vin:[0-9a-f]{6}\]$/);
  assert.equal(maskVin(' '), '');
});

test('a value loses what identifies a person, by the name of each field', () => {
  const redacted = redactValue({
    vin: VIN, 'x-vin': 'VIN1', guid: 'customer-guid', subscriberGuid: '', nickName: 'My Secret Car', email: '', phone: null, latitude: 37.3346, longitude: '-122.009', parkedLatitude: 0,
    access_token: 'secret', 'X-API-KEY': 'secret', modelName: 'bZ4X', fuel: 62, telemetry: { odo: { value: 4120, unit: 'mi' } },
    image: 'https://example.com/car.png?sig=secret', iconUrl: 'car.png?sig=secret', provinces: 'CA', deep: [{ pin: 1234 }],
  }) as Json;
  const { vin, 'x-vin': header, guid, ...rest } = redacted;
  assert.deepEqual([vin, header], [maskVin(VIN), maskVin('VIN1')]);
  assert.match(String(guid), /^guid:[0-9a-f]{8}$/);
  assert.deepEqual(rest, {
    subscriberGuid: '', nickName: '[redacted]', email: '', phone: '', latitude: '[redacted-coord:present]', longitude: '[redacted-coord:present]', parkedLatitude: '[redacted-coord:zero]',
    access_token: '[redacted]', 'X-API-KEY': '[redacted]', modelName: 'bZ4X', fuel: 62, telemetry: { odo: { value: 4120, unit: 'mi' } },
    image: 'https://example.com/car.png', iconUrl: 'car.png', provinces: 'CA', deep: [{ pin: '[redacted]' }],
  });
});

test('text loses what looks like a token, an address, a number or a VIN, and nothing else', () => {
  for (const [text, redacted] of [
    ['sent Bearer abc.def-123== to', 'sent Bearer [redacted] to'],
    ['id eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl end', 'id [redacted-jwt] end'],
    ['see https://example.com/path?token=secret#part now', 'see https://example.com/path now'],
    ['mail driver@example.com or d***@example.com', 'mail [redacted-email] or [redacted-email]'],
    ['call +1 (415) 555-0199, 4155550199x or ***-***-1234', 'call [redacted-phone], 4155550199x or [redacted-phone]'],
    ['call 415-555-0199 now', 'call [redacted-phone] now'],
    [`car ${VIN} here`, `car ${maskVin(VIN)} here`],
  ]) {
    assert.equal(redactText(text), redacted);
  }
  for (const plain of ['2026-12-14T20:30:00Z', '1790900000000', 'returnCode=000000', 'the decoder’s hash 0123456789abcdef0 stays', 'ABCDEFGHJKLMNPRST']) {
    assert.equal(redactText(plain), plain);
  }
  assert.equal(redactUrl('not an address?token=secret'), 'not an address');
});

test('a large value is cut where it stops explaining anything', () => {
  const nested = (depth: number): Json => (depth ? { a: nested(depth - 1) } : { b: 1 });
  assert(JSON.stringify(redactValue(nested(7))).includes('"b":1'));
  assert(JSON.stringify(redactValue(nested(8))).includes('[max-depth]'));
  const list = redactValue(Array(52).fill(1)) as unknown[], fields = redactValue(Object.fromEntries(Array.from({ length: 83 }, (_, i) => [`f${i}`, i]))) as Json;
  assert.deepEqual([list.length, list.at(-1), Object.keys(fields).length, fields._truncatedKeys], [51, '[+2 more items]', 81, 3]);
  assert.equal(redactValue('x'.repeat(2005)), `${'x'.repeat(2000)}…[truncated:2005]`);
  assert.deepEqual([redactValue(null), redactValue(true)], [null, true]);
});

test('a sign-in step shows what was asked, and only whether it was answered', () => {
  const step = redactAuthNode({
    authId: 'eyJ.secret', tokenId: '', stage: 'OTP', header: 'Sign in as driver@example.com', message: 5, code: 401, reason: 'Unauthorized',
    callbacks: [{
      type: 'ChoiceCallback', output: [{ name: 'prompt', value: 'Choose' }, { name: 'choices', value: ['Email (d***@example.com)', 'SMS (***-***-1234)'] }],
      input: [{ name: 'IDToken1', value: 'secret-choice' }, { name: 'IDToken2', value: '' }],
    }],
  });
  assert.deepEqual(step, {
    hasAuthId: true, hasTokenId: false, stage: 'OTP', header: 'Sign in as [redacted-email]', message: undefined, code: 401, reason: 'Unauthorized',
    callbacks: [{
      type: 'ChoiceCallback', output: [{ name: 'prompt', value: 'Choose' }, { name: 'choices', value: ['Email ([redacted-email])', 'SMS ([redacted-phone])'] }],
      input: [{ name: 'IDToken1', hasValue: true }, { name: 'IDToken2', hasValue: false }],
    }],
  });
  assert.deepEqual(redactAuthNode('nothing').callbacks, []);
});

test('the same problem has the same name', () => {
  assert.equal(fingerprintOf(['api-error', ' Status ', '503', 'Vehicle data: unavailable!', '']), 'api-error:status:503:vehicle-data-unavailable');
  assert.deepEqual([fingerprintOf(['', '!']), fingerprintOf(['a'.repeat(200)]).length], ['unknown', 155]);
});

// --- Reports

const bytes = (json: string): number => new TextEncoder().encode(json).length;

async function content(change: Partial<ReportContent> = {}): Promise<ReportContent> {
  const phone = new Phone(), car = await phone.withCar({ vin: VIN, brand: 'T', modelYear: '2025', modelName: 'bZ4X', nickName: 'My Secret bZ4X', grade: 'Limited' });
  phone.lexus.payloads.status = { status: {
    occurrenceDate: '2026-10-01T10:00:00Z', latitude: 37.3346, longitude: -122.009, telemetry: telemetry(62),
    vehicleStatus: [{ category: 'Other', sections: [{ section: 'Hood', values: [{ value: 'Closed' }] }] }],
  } };
  await phone.ask('status', car.vin, car, 0, phone.now);
  return {
    id: 'report-1', at: NOW, deviceId: 'device-1', trigger: 'user', category: 'car-data', fingerprint: 'user:car-data', errorSummary: 'Couldn’t refresh',
    app: { version: '1.0.1', exactVersion: 'exact', demo: false, signedIn: true, route: 'status', warning: '', online: true, visibility: 'visible' },
    device: { model: 'iPhone', hardwareId: 'iPhone18,2', osVersion: 'iOS 27.1', locale: 'en_US', timezone: 'UTC' },
    car, saved: await phone.ask('savedVehicle'), trace: [], sessionEvents: [], snapshots: [], ...change,
  };
}

test('a report says what the car is and how it looks, but not whose it is or where', async () => {
  const report = buildReport(await content({ userNote: ` Mail driver@example.com about ${VIN} `, sessionEvents: [{ at: NOW, kind: 'signed in', detail: 'Bearer secret' }] }));
  const said = JSON.stringify(report) + formatReportPreview(report);
  for (const secret of [VIN, 'My Secret bZ4X', '37.3346', '122.009', 'driver@example.com', 'secret']) {
    assert(!said.includes(secret), `the report holds ${secret}`);
  }
  const { garage, decodedState, capturedIso } = JSON.parse(report.meta_json);
  assert.deepEqual([garage.car.vin, decodedState.status.fuel, decodedState.status.hasLocation, capturedIso], [maskVin(VIN), 62, true, new Date(NOW).toISOString()]);
  assert.deepEqual([report.user_car, report.vehicle_summary, report.user_note], ['2025 Toyota bZ4X Limited', 'T 2025 bZ4X', `Mail [redacted-email] about ${maskVin(VIN)}`]);
  const { car, saved } = await content();
  const lost = buildReport(await content({ saved: { ...saved, status: { ...saved.status, latitude: 0, longitude: 0 } } }));
  assert.equal(JSON.parse(lost.meta_json).decodedState.status.hasLocation, false);
  assert.deepEqual([defaultCarOf({ ...car, brand: 'L' }), defaultCarOf({ ...car, brand: 'X' }), defaultCarOf({ ...car, vin: '' })], ['2025 Lexus bZ4X Limited', '2025 X bZ4X Limited', '']);
  const blank = buildReport(await content({ car: { ...car, vin: '', brand: '', modelYear: '', modelName: '', generation: '', fuelType: '' }, userCar: 'My other car' }));
  assert.deepEqual([blank.user_note, blank.user_car, blank.vehicle_summary], [null, 'My other car', 'none']);
});

test('each field keeps within what the server takes', async () => {
  const long = 'é'.repeat(5000);
  const report = buildReport(await content({
    category: long, errorSummary: long, userNote: long, userCar: long,
    app: { version: long, exactVersion: long, demo: false, signedIn: true, route: long, warning: long, online: true, visibility: '' },
  }));
  assert.deepEqual([report.category.length, report.error_summary.length, report.user_note?.length, report.user_car?.length, report.app_version.length], [60, 950, 3900, 195, 60]);
  assert(bytes(report.meta_json) <= 28_500);
  const { truncated, originalBytes, preview } = JSON.parse(report.meta_json);
  assert.deepEqual([truncated, originalBytes > 28_500, preview.startsWith('{"schemaVersion":1')], [true, true, true]);
  assert.equal(boundedJson({ a: 1 }, 10), '{"a":1}');
});

test('a long trace loses its oldest calls first', async () => {
  const trace = (detail: string, count: number): TraceEntry[] => Array.from({ length: count }, (_, at) => ({ at, kind: 'api-ok', endpoint: 'status', method: 'GET', status: 200, detail, error: '' }));
  const kept = JSON.parse(buildReport(await content({ trace: trace('x'.repeat(300), 120), sessionEvents: [{ at: 1, kind: 'signed in', detail: '' }] })).trace_json);
  assert(kept.trace.length >= 50 && kept.trace.length < 120 && kept.trace[0].at === 0, `${kept.trace.length}`);
  assert.equal(kept.session.length, 1);
  assert.equal(JSON.parse(buildReport(await content({ trace: trace('x'.repeat(9000), 20) })).trace_json).truncated, true);
});

test('many replies put the failures first, and then leave out those that explain the least', async () => {
  const snapshot = (endpoint: string, change: Partial<EndpointSnapshot> = {}): EndpointSnapshot => ({
    endpoint, ok: true, status: 200, at: 5, error: '', payload: 'p'.repeat(6000), failAt: 0, failStatus: 0, failError: '', failPayload: null, ...change,
  });
  const failed = { ok: false, status: 503, failAt: 6, failStatus: 503, failError: 'Busy', failPayload: 'f'.repeat(6000) };
  const kept = async (snapshots: EndpointSnapshot[]): Promise<EndpointSnapshot[]> => JSON.parse(buildReport(await content({ snapshots })).snapshots_json);
  const small = await kept([
    snapshot('garage', { at: 9, payload: 1 }), snapshot('tires', { ...failed, failAt: 4, payload: 2, failPayload: 1 }), snapshot('status', { ...failed, payload: 3, failPayload: 1 }),
    snapshot('spec', { payload: 4, failAt: 7 }),
  ]);
  assert.deepEqual(small.map(({ endpoint, payload }) => [endpoint, payload]), [['spec', 4], ['status', 3], ['tires', 2], ['garage', 1]], 'one that failed before counts as a failure');
  const middle = await kept([snapshot('garage'), snapshot('spec'), snapshot('engine'), snapshot('status', failed)]);
  assert.deepEqual(middle.map(({ payload }) => payload === 'p'.repeat(6000)), [false, true, true, true]);
  assert.deepEqual(middle[0], { ...snapshot('status', failed), payload: '[omitted-for-size]' });
  const large = await kept([...Array.from({ length: 8 }, (_, i) => snapshot(`e${i}`)), snapshot('status', failed)]);
  assert.deepEqual([large[0].endpoint, large[0].payload, String(large[0].failPayload).length, large[1].payload], ['status', undefined, 6000, '[ok-omitted-for-size]']);
});
