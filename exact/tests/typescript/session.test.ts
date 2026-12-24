// The session through renewal, refusal and sign-out: what each does to the reads, to what is saved, and to the log
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Result } from '../../lexy/app.contract.d.ts';
import { jwt, Phone, print, reply, type Answer } from './support';

const garage = (phone: Phone): Promise<Result<'garage'>> => phone.ask('garage', true, 0, phone.now);
const session = (phone: Phone): Promise<Result<'session'>> => phone.ask('session', phone.now);
const cars = (phone: Phone): number => phone.rows('SELECT vin FROM cars').length;
const kinds = async (phone: Phone): Promise<string[]> => (await phone.log()).map(({ kind }) => kind);

async function signedIn(): Promise<Phone> {
  const phone = new Phone();
  assert.equal((await phone.signIn()).ok, true);
  assert.equal((await garage(phone)).car.vin, 'VIN1');
  return phone;
}

test('a launch with nothing saved is signed out, asks nothing, and logs it once', async () => {
  const phone = new Phone();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await session(phone), { signedIn: false, demo: false, expiresAt: 0, status: 401, error: '' });
    phone.relaunch();
  }
  assert.deepEqual([phone.sent, await kinds(phone)], [[], ['no saved session']]);
  assert.deepEqual(await garage(phone).then(({ ok, status, error }) => [ok, status, error]), [false, 401, 'Signed out']);
});

test('a request says who asks', async () => {
  const phone = await signedIn(), [headers] = phone.sent.filter(({ path }) => path.endsWith('/guid')).map(({ headers }) => headers);
  assert.deepEqual([headers.Authorization, headers['X-GUID'], headers['X-APPBRAND']], ['Bearer access-1', 'guid-1', 'L']);
  assert.deepEqual(await session(phone), { signedIn: true, demo: false, expiresAt: phone.now + 3_600_000, status: 200, error: '' });
});

test('a lapsed token is renewed once, and the read then answers', async () => {
  for (const refusal of [401, 403]) {
    const phone = await signedIn();
    phone.lexus.refusal = refusal;
    phone.lexus.lapse();
    assert.equal((await garage(phone)).ok, true);
    assert.equal((await garage(phone)).ok, true);
    assert.deepEqual(phone.lexus.forms.map(({ grant_type: grant }) => grant).filter(Boolean), ['authorization_code', 'refresh_token']);
    const last = phone.sent.at(-1)!;
    assert.deepEqual([last.headers.Authorization, last.headers['X-GUID']], ['Bearer access-2', 'guid-1']);
    const [renewed, began] = await phone.log();
    assert.deepEqual([began.kind, began.detail, renewed.kind, renewed.detail], [
      'signed in', `refresh token ${print('refresh-1')}`, 'refreshed', `sent ${print('refresh-1')}, got ${print('refresh-2')}; the access token lasts 3600 s`,
    ]);
  }
});

test('the log counts the renewals since the last sign-in', async () => {
  const phone = await signedIn(), counted = async (): Promise<number[]> => {
    const { signedInAt, refreshes, lastRefreshAt } = await phone.ask('sessionLog', 0);
    return [signedInAt, refreshes, lastRefreshAt];
  };
  const began = phone.now;
  assert.deepEqual(await counted(), [began, 0, 0]);
  for (let i = 1; i <= 2; i++) {
    phone.now += 1000;
    phone.lexus.lapse();
    await garage(phone);
    assert.deepEqual(await counted(), [began, i, phone.now]);
  }
  phone.database.exec("DELETE FROM session_log WHERE kind = 'signed in'");
  assert.deepEqual(await counted(), [0, 2, phone.now], 'a log that begins later counts what it has');
  await phone.signIn();
  assert.deepEqual(await counted(), [phone.now, 0, 0]);
  // Lexus may let a refresh token be used again
  phone.lexus.lapse();
  phone.lexus.tokens.push(phone.lexus.issue({}, { refresh_token: undefined }));
  await garage(phone);
  assert.match((await phone.log())[0].detail, /^sent [0-9a-f]{6}, got the same token; the access token lasts 3600 s$/);
});

test('a read without a reply says that Lexus is out of reach', async () => {
  const phone = await signedIn();
  phone.lexus.instead = () => 'no reply';
  const { ok, status, error, car } = await garage(phone);
  assert.deepEqual([ok, status, error, car.vin], [false, 0, 'Couldn’t reach Lexus: https://onecdn.telematicsct.com did not answer.', 'VIN1']);
});

// Lexus's token endpoint answers a phone in another region with a page, for which the screens offer to sign out
test('a renewal that fails keeps the session and the car, and says what kind of failure it was', async () => {
  const phone = await signedIn();
  phone.lexus.lapse();
  const refused = (code: string, status: number): string => `Lexus refused to renew the session (${code}, HTTP ${status})`;
  const page = '<html>Forbidden</html>';
  for (const [renewal, status, error, logged] of [
    [reply(503, { error: 'invalid_grant' }), 503, 'The provider answered 503. Try again later.', 'HTTP 503 server'],
    [reply(429, { error: 'slow_down' }), 429, 'The provider answered 429. Try again later.', 'HTTP 429 server'],
    [reply(408, { error: 'request_timeout' }), 408, 'The provider refused (request_timeout).', 'HTTP 408 request_timeout'],
    [reply(403, { error: 'access_denied' }), 401, refused('access_denied', 403), 'HTTP 403 access_denied'],
    [reply(400, { error: 'invalid_request' }), 401, refused('invalid_request', 400), 'HTTP 400 invalid_request'],
    [reply(403, page), 401, refused('invalid_response', 403), 'HTTP 403 invalid_response'],
    [reply(200, { token_type: 'Bearer' }), 200, 'The provider\'s reply was unreadable: no access token.', 'an unusable reply invalid_response'],
    ['no reply', 0, 'Couldn’t reach Lexus: https://login.lexusdriverslogin.com did not answer.', 'no reply: the request was cut off or failed, and may have reached Lexus'],
    // A code that does not look like one stays out of the log
    [reply(400, { error: 'driver@example.com' }), 401, refused('driver@example.com', 400), 'HTTP 400'],
  ] as [Answer, number, string, string][]) {
    phone.lexus.tokens.push(renewal);
    const read = await garage(phone);
    assert.deepEqual([read.ok, read.status, read.error, read.car.vin], [false, status, error, 'VIN1']);
    assert.equal((await session(phone)).signedIn, true, error);
    const [{ kind, detail }] = await phone.log();
    assert.deepEqual([kind, detail], ['refresh failed', `sent ${print('refresh-1')}; ${logged}`]);
  }
  assert.equal(cars(phone), 1);
});

test('a refusal of the renewed token reads as a 401 and keeps the session', async () => {
  const phone = await signedIn();
  phone.lexus.instead = () => reply(403, '');
  const { status, error } = await garage(phone);
  assert.deepEqual([status, error, (await session(phone)).signedIn], [401, 'Lexus rejected the session', true]);
  const [refused, refreshed] = await phone.log();
  assert.deepEqual([refused.kind, refused.detail, refreshed.kind], ['request refused', 'HTTP 403 on /oneapi/v2/vehicle/guid', 'refreshed']);
});

test('a session that Lexus ends says why, and takes the account\'s data along', async () => {
  const other = jwt({ iss: 'https://login.example', sub: 'user-1', aud: 'oneappsdkclient', iat: 1, exp: 9_000_000_000 });
  for (const [renewal, code, error] of [
    [reply(400, { error: 'invalid_grant' }), 'invalid_grant', 'The provider ended the session. Sign in again.'],
    [reply(400, { error: 'login_required' }), 'login_required', 'The provider asks you to sign in again.'],
    [reply(200, { access_token: 'a', refresh_token: 'r', token_type: 'Bearer', expires_in: 3600, id_token: other }), 'invalid_response',
      'The session cannot continue: the ID token is from another issuer. Sign in again.'],
  ] as const) {
    const phone = await signedIn();
    phone.lexus.lapse();
    phone.lexus.tokens.push(renewal);
    const read = await garage(phone);
    assert.deepEqual([read.status, read.error, read.car.vin], [401, error, '']);
    assert.deepEqual(await session(phone), { signedIn: false, demo: false, expiresAt: 0, status: 401, error });
    assert.equal(cars(phone), 0);
    const [{ kind, detail }] = await phone.log();
    assert.deepEqual([kind, detail], ['session deleted', `the session ended (${code})`]);
    // The next launch still says why, and the log does not call it missing
    phone.relaunch();
    assert.equal((await session(phone)).error, error);
    assert.equal((await kinds(phone))[0], 'session deleted');
  }
});

test('a renewal that the Keychain cannot keep is not called a refusal by Lexus', async () => {
  const phone = await signedIn();
  phone.lexus.lapse();
  phone.locked = 'The Keychain is locked.';
  assert.equal((await garage(phone)).error, 'The Keychain is locked.');
  assert.deepEqual(await kinds(phone), ['signed in']);
});

test('an end that the Keychain cannot keep leaves the session as it is', async () => {
  const phone = await signedIn();
  phone.lexus.lapse();
  phone.lexus.tokens.push(reply(400, { error: 'invalid_grant' }));
  phone.locked = 'The Keychain is locked.';
  const read = await garage(phone);
  assert.deepEqual([read.ok, read.status, read.error], [false, 0, 'The Keychain is locked.']);
  assert.equal((await session(phone)).signedIn, true);
  assert.deepEqual(await kinds(phone), ['signed in'], 'the log tells of a refusal that did not count');
});

test('a Keychain that cannot be read is not a sign-out', async () => {
  const phone = await signedIn();
  phone.unreadable = 'Unlock the device and try again.';
  await assert.rejects(session(phone), /Unlock the device/);
  const read = await garage(phone);
  assert.deepEqual([read.ok, read.car.vin, phone.keychain.size, cars(phone)], [false, '', 1, 1]);
  phone.unreadable = '';
  assert.deepEqual([(await session(phone)).signedIn, (await garage(phone)).car.vin], [true, 'VIN1']);
});

test('a sign-out revokes the token and forgets the account', async () => {
  const phone = await signedIn();
  phone.keychain.set('lexy.demo', '');
  phone.now += 5000;
  assert.deepEqual(await phone.ask('signOut', phone.now), { ok: true, status: 200, error: '' });
  assert.deepEqual([phone.lexus.revoked, [...phone.keychain], cars(phone)], [['refresh-1'], [], 0]);
  assert.equal((await garage(phone)).status, 401);
  assert.deepEqual((await session(phone)), { signedIn: false, demo: false, expiresAt: 0, status: 401, error: '' });
  const [out, began] = await phone.log();
  assert.deepEqual([out, began.kind], [{ at: phone.now, kind: 'signed out', detail: 'from Settings' }, 'signed in']);
});

const pass = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('a sign-out out of reach of Lexus revokes the token at the next one', async () => {
  const phone = await signedIn();
  // Hear nothing long after the device has forgotten the account
  phone.lexus.revocation = async (): Promise<Answer> => {
    while (phone.keychain.size || cars(phone)) {
      await pass();
    }
    for (let i = 0; i < 20; i++) {
      await pass();
    }
    return 'no reply';
  };
  assert.equal((await phone.ask('signOut', phone.now)).ok, true);
  phone.lexus.revocation = () => reply(200, '');
  phone.lexus.revoked.length = 0;
  await phone.signIn();
  await phone.ask('signOut', phone.now);
  assert.deepEqual(phone.lexus.revoked, ['refresh-2', 'refresh-1']);
});

test('a session of an early build is forgotten with its data, as a sign-out', async () => {
  const phone = await signedIn();
  phone.keychain.set('lexy.session', '{}');
  phone.keychain.set('lexy.demo', '1');
  phone.keychain.delete('lexy.lexus');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await session(phone)), { signedIn: false, demo: false, expiresAt: 0, status: 401, error: '' });
  }
  assert.deepEqual([[...phone.keychain], cars(phone)], [[], 0]);
  const [{ kind, detail }, before] = await phone.log();
  assert.deepEqual([kind, detail, before.kind], ['signed out', 'this build keeps the session differently: sign in again', 'signed in']);
});

test('the log keeps so many events of the session and, apart from them, so many diagnostics', async () => {
  const phone = await signedIn(), insert = phone.database.prepare('INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)');
  for (let i = 0; i < 250; i++) {
    insert.run(phone.now, 'filler', `${i}`);
    insert.run(phone.now, 'performance data', `${i}`);
  }
  await phone.signIn();
  const events = await phone.log(), diagnostics = events.filter(({ kind }) => kind === 'performance data');
  assert.deepEqual([events[0].kind, diagnostics.length, events.length], ['signed in', 100, 300]);
  assert.deepEqual([diagnostics[0].detail, diagnostics.at(-1)!.detail], ['249', '150']);
  // A log of diagnostics alone never pushes out an event of the session
  for (let i = 0; i < 150; i++) {
    await phone.ask('logVehicleState', 'status', 'live', 'visible', true, '', false, false, true, 200, 200, false, phone.now, phone.now);
  }
  const later = await phone.log();
  assert.deepEqual([later.length, later.filter(({ kind }) => kind === 'vehicle state').length], [300, 100]);
});

test('the log says what the screens showed', async () => {
  const phone = await signedIn(), at = phone.now;
  for (const [visibility, online, warning, garagePending, statusPending, garageOK, garageCode, statusCode, statusError, fetched, line] of [
    ['hidden', true, '', false, false, true, 200, 200, false, at, 'page=hidden; online=true; warning=none; vehicle=ready (HTTP 200); status=ready (HTTP 200); data age=2500 ms'],
    ['visible', false, 'You’re offline', false, false, false, 0, 0, true, 0,
      'page=visible; online=false; warning=You’re offline; vehicle=failed (no HTTP status); status=failed (no HTTP status); data age=unknown'],
    ['visible', true, 'Couldn’t refresh', true, true, false, 0, 503, true, at + 9000,
      'page=visible; online=true; warning=Couldn’t refresh; vehicle=pending (no HTTP status); status=pending (HTTP 503); data age=0 ms'],
  ] as const) {
    const answer = await phone.ask(
      'logVehicleState', 'status', 'live', visibility, online, warning, garagePending, statusPending, garageOK, garageCode, statusCode, statusError, fetched, at + 2500,
    );
    assert.deepEqual(answer, { ok: true, status: 200, error: '' });
    const [{ kind, detail, at: logged }] = await phone.log();
    assert.deepEqual([kind, detail, logged], ['vehicle state', `screen=status; data=live; ${line}`, at + 2500]);
  }
});

test('a log that cannot be read or written stops nothing', async () => {
  const phone = await signedIn();
  phone.isFull = () => true;
  assert.equal((await garage(phone)).ok, true);
  phone.isFull = () => false;
  phone.database.exec('DROP TABLE session_log');
  assert.deepEqual(await phone.ask('sessionLog', 0), { signedInAt: 0, refreshes: 0, lastRefreshAt: 0, records: '' });
});

test('the log holds no token, account or address', async () => {
  const phone = await signedIn();
  phone.lexus.lapse();
  await garage(phone);
  await phone.ask('signOut', phone.now);
  const details = phone.rows('SELECT detail FROM session_log').join('\n');
  assert(!/access-\d|refresh-\d|sso-token|test-code|guid-1|user-1|@/.test(details), details);
});
