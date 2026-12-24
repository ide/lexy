// What passes between the app's TypeScript and its native module, and what one call keeps for the next
import { mock, test } from 'bun:test';
import assert from 'node:assert/strict';

type Request = { token: string; operation: string; payload: string };

/** Stands in for the native module */
const native = {
  turn: {
    token: 'turn-1', session: 'kept',
    secrets: [{ name: 'lexy.lexus', value: 'session', error: null }, { name: 'lexy.demo', value: null, error: null }, { name: 'lexy.maps', value: null, error: 'Locked' }],
  },
  asked: [] as Request[],
  ended: [] as unknown[],
  body: '',
  error: null as string | null,
};
mock.module('local/lexy-host', () => ({
  beginTurn: async () => native.turn,
  request: async (request: Request) => {
    native.asked.push(request);
    return native.error === null ? { ok: true, body: native.body, error: '' } : { ok: false, body: '', error: native.error };
  },
  endTurn: async (end: unknown) => native.ended.push(end) > 0,
}));
const { host } = await import('../../lexy/host');
const { clearObserved } = await import('../../lexy/app');

/** The last request, with its payload as JSON where it is some */
function last(): [string, unknown] {
  const { token, operation, payload } = native.asked.at(-1)!;
  assert.equal(token, 'turn-1');
  try {
    return [operation, JSON.parse(payload)];
  } catch {
    return [operation, payload];
  }
}

test('a turn begins with the Keychain\'s items, which writes keep up to date', async () => {
  assert.equal(await host.begin(), 'kept');
  assert.deepEqual([host.keychain.get('lexy.lexus'), host.keychain.get('lexy.demo'), host.keychain.get('unknown')], ['session', null, null]);
  let why = '';
  try {
    host.keychain.get('lexy.maps');
  } catch (e) {
    why = String(e);
  }
  assert.equal(why, 'Error: Locked', 'an item that cannot be read looked missing');
  await host.keychain.set('lexy.maps', 'waze');
  assert.deepEqual([last(), host.keychain.get('lexy.maps')], [['secret.set', { name: 'lexy.maps', value: 'waze' }], 'waze']);
  await host.keychain.forget('lexy.lexus');
  assert.deepEqual([last(), host.keychain.get('lexy.lexus')], [['secret.forget', { name: 'lexy.lexus' }], null]);
  native.error = 'Unlock the device';
  await assert.rejects(Promise.resolve(host.keychain.set('lexy.demo', '1')), /Unlock the device/);
  native.error = null;
  assert.equal(host.keychain.get('lexy.demo'), null, 'a write that failed was taken for done');
  await host.end('memory');
  assert.deepEqual(native.ended, [{ token: 'turn-1', session: 'memory' }]);
});

test('a request that fails says why, or which one it was', async () => {
  native.error = 'Lexy couldn’t access its saved data';
  await assert.rejects(host.database.write([]), /couldn’t access its saved data/);
  native.error = '';
  await assert.rejects(host.database.write([]), /Native host request database\.write failed\./);
  native.error = null;
});

test('the database, the early files and UIKit take JSON', async () => {
  await host.database.write([{ sql: 'DELETE FROM cars' }]);
  assert.deepEqual(last(), ['database.write', [{ sql: 'DELETE FROM cars' }]]);
  native.body = '{"columns":["key"],"rows":[["maps"]]}';
  assert.deepEqual([await host.database.query('SELECT key FROM choices WHERE key = ?', ['maps']), last()], [
    { columns: ['key'], rows: [['maps']] }, ['database.query', { sql: 'SELECT key FROM choices WHERE key = ?', params: ['maps'] }],
  ]);
  native.body = '[1,2]';
  assert.deepEqual([[...await host.files.read('maps.json')], last()], [[1, 2], ['legacy.read', 'app:/data/lexy/maps.json']]);
  native.body = '["maps.json"]';
  assert.deepEqual([await host.files.list(), last()], [['maps.json'], ['legacy.list', 'app:/data/lexy']]);
  await host.files.remove('maps.json');
  assert.deepEqual(last(), ['legacy.remove', 'app:/data/lexy/maps.json']);
  native.body = '{"opened":true}';
  assert.deepEqual([await host.native({ op: 'open', url: 'maps://' }), last()], [{ opened: true }, ['lexy.native', { op: 'open', url: 'maps://' }]]);
});

test('an HTTP request names all that the native side checks, and a redirect is only for who asks for it', async () => {
  native.body = '{"status":200,"headers":{},"body":"ok"}';
  assert.equal((await host.send('https://example.com', { headers: { VIN: 'VIN1' } })).body, 'ok');
  assert.deepEqual(last(), ['lexy.http', { url: 'https://example.com', method: 'GET', headers: [['vin', 'VIN1']], timeout: 15_000 }]);
  await host.send('https://example.com', { method: 'POST', headers: {}, body: 'a=1', timeout: 60_000 }, { group: 'g', start: [{ url: 'https://example.com/b', headers: { VIN: 'VIN1' } }] });
  assert.deepEqual(last(), ['lexy.http', {
    url: 'https://example.com', method: 'POST', headers: [], body: 'a=1', timeout: 60_000, group: 'g', start: [{ url: 'https://example.com/b', headers: [['vin', 'VIN1']] }],
  }]);
  await host.send('https://example.com', { method: 'POST', headers: {}, body: 'a=1', renews: 'lexy.lexus' });
  assert.deepEqual(last(), ['lexy.renew', { url: 'https://example.com', method: 'POST', headers: [], body: 'a=1', timeout: 15_000, item: 'lexy.lexus' }]);
  native.body = '{"status":302,"headers":{"location":"app:/"},"body":""}';
  await assert.rejects(host.send('https://example.com', { headers: {} }), /unexpected redirect/);
  assert.equal((await host.send('https://example.com', { headers: {}, redirect: 'manual' })).headers.location, 'app:/');
});

/**
 * The host keeps this in memory through an update of the app's code, which then reads what the old code kept. A field that
 * is renamed, or whose shape changes, would lose or misread it, so add a new one instead.
 */
test('the memory between two calls keeps its fields', async () => {
  const memory = {
    databaseReady: true, runtimeLaunchAt: 5, latestAt: 7, sso: { attempt: 3, token: 'sso' }, cookies: [['route', 'one']],
    snapshot: { vin: 'VIN1', group: 'g', remaining: [{ url: 'https://example.com', headers: { VIN: 'VIN1' } }], started: true },
    retries: { refused: [['lexy.lexus', { token: 'a', at: 1 }]], revocations: [['lexy.lexus', [{ refreshToken: 'r' }]]] },
    demoCar: { locked: false, trunkOpen: true, engineSince: 9, nickName: 'Road Trip', pending: [{ command: 'door-lock', at: 8 }], reportedAt: 6 },
    demoServer: { readAt: 4, paths: ['/v1/remote/route/status'], failing: true, renewed: { chain: 'chain', count: 2 }, climate: { settingsOn: false } },
  };
  native.turn.session = JSON.stringify(memory);
  native.body = '{"session":"s","metrics":[]}';
  assert.equal((await clearObserved()).ok, true);
  const kept = JSON.parse((native.ended.at(-1) as { session: string }).session);
  assert.deepEqual(kept, memory);
  // One that an older build left out has the value of a launch
  native.turn.session = '{"latestAt":7}';
  await clearObserved();
  assert.equal(JSON.parse((native.ended.at(-1) as { session: string }).session).latestAt, 7);
});
