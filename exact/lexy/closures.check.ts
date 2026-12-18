// bun exact/lexy/closures.check.ts
// Drives app.ts's status source over a full snapshot, then a sparse one (the
// lock-only doors a drive leaves), and checks the fold keeps the windows;
// then a failed read, which keeps the last good reading; and the move of an
// earlier build's files into the database.
const L = import.meta.dir;
const telemetry = { fugage: { value: 62 }, rage: { value: 214 }, odo: { value: 12482 } };
const full = { occurrenceDate: '2026-10-01T10:00:00Z', telemetry, vehicleStatus: [
  { category: 'Driver Side', sections: [
    { section: 'Door', values: [{ value: 'Closed' }, { value: 'Locked' }] },
    { section: 'Window', values: [{ value: 'Closed' }] },
  ] },
  { category: 'Other', sections: [{ section: 'Trunk', values: [{ value: 'Closed' }, { value: 'Locked' }] }] },
] };
const sparse = { occurrenceDate: '2026-10-01T12:00:00Z', telemetry, vehicleStatus: [
  { category: 'Driver Side', sections: [{ section: 'Door', values: [{ value: 'Unlocked' }] }] },
] };
let next: object = full;
import { lexusRealm, memoryStorage, memoryStore, signIn } from './check-support';
const realm = lexusRealm(async () => new Response(JSON.stringify({ payload: { status: next } }), { status: 200, headers: { 'content-type': 'application/json' } }));
globalThis.fetch = realm.fetch as typeof fetch;
const { answer } = await import(L + '/check-sources.ts');
const store = memoryStore();
// An in-memory app:/data holding a build's files from before the database
// (a closure fold and a maps choice), and the database as bun:sqlite, with
// INTEGER results as bigint as the host's are.
const disk = new Map<string, Uint8Array>();
const utf8 = (o: unknown) => new TextEncoder().encode(typeof o === 'string' ? o : JSON.stringify(o));
disk.set('app:/data/lexy/closures.json', utf8({ vin: 'VIN0', seq: 1, rows: { 'Other/Hood': { category: 'Other', section: 'Hood', order: 0, position: { value: 'Closed', at: 5 } } } }));
disk.set('app:/data/lexy/maps.json', utf8('waze'));
disk.set('app:/data/lexy/status.json', utf8('{'));
disk.set('app:/data/lexy/unrelated.json', utf8({}));
let statusTxCommands: string[][] = [];
const { storage, database: db } = memoryStorage({
  files: disk,
  beforeWrite: (commands) => {
    const isLegacyMigration = commands.some(c => c.params?.[0] === 'VIN0');
    const sqls = commands.map(c => c.sql);
    if (!isLegacyMigration && (sqls.some(s => s.includes('INTO closures')) || sqls.some(s => s.includes('INTO readings')))) {
      statusTxCommands.push(sqls);
    }
  },
});
const now = 1_790_900_000_000;
await signIn(answer, store, storage);
const car = { vin: 'VIN1', modelName: '', nickName: '', capabilities: [] };
const show = (s: any) => s.sections.map((x: any) => `${x.category}/${x.section}=${x.values.join('+')}`).join(' ');

const a = await answer('status', [car.vin, car, 0, now], store, storage, null);
console.log('1 full:  ', show(a), 'stale', a.closuresStaleMs);
next = sparse;
const b = await answer('status', [car.vin, car, 1, now], store, storage, null);
console.log('2 sparse:', show(b), 'stale', b.closuresStaleMs ? new Date(b.closuresStaleMs).toISOString() : 0);
// 3. A failed re-read answers the last good reading, with the failure.
realm.rest = async () => { throw new TypeError('offline'); };
const c = await answer('status', [car.vin, car, 2, now], store, storage, null);
console.log('3 failed:', show(c), 'ok', c.ok, 'status', c.status, 'error', JSON.stringify(c.error));
// 4. An older snapshot does not win over what is held.
realm.rest = async () => new Response(JSON.stringify({ payload: { status: { occurrenceDate: '2026-10-01T09:00:00Z', telemetry, vehicleStatus: [{ category: 'Driver Side', sections: [{ section: 'Window', values: [{ value: 'Open' }] }] }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
const d = await answer('status', [car.vin, car, 3, now], store, storage, null);
console.log('4 older:', show(d));
// 5. The fold is the database's, per car, and a different car starts fresh;
// the earlier build's files were moved into it and removed.
const vins = (db.prepare('SELECT DISTINCT vin FROM closures ORDER BY vin').values() as unknown[][]).map(r => String(r[0]));
next = { occurrenceDate: '2026-10-02T09:00:00Z', telemetry, vehicleStatus: [{ category: 'Other', sections: [{ section: 'Hood’s', values: [{ value: 'Closed' }] }] }] };
realm.rest = async () => new Response(JSON.stringify({ payload: { status: next } }), { status: 200, headers: { 'content-type': 'application/json' } });
const e = await answer('status', ['VIN2', { ...car, vin: 'VIN2' }, 4, now], store, storage, null);
const maps = await answer('mapsApp', [0], store, storage, null);
// 6. A host with no storage still answers what Lexus said.
const bare = await answer('status', ['VIN3', { ...car, vin: 'VIN3' }, 5, now], store, null, null);
console.log('5 vins:', vins.join(','), 'new car:', show(e), 'maps:', maps.provider, 'files left:', disk.size);
console.log('6 no storage:', bare.ok, show(bare));
// Every status save commits closures and readings together in one transaction.
const atomicClosureStatusTx = statusTxCommands.length === 4 && statusTxCommands.every(sqls =>
  sqls.some(s => s.includes('INTO closures')) && sqls.some(s => s.includes('INTO readings')),
);
console.log('7 atomic closure+status tx:', atomicClosureStatusTx, 'count:', statusTxCommands.length);
const ok = atomicClosureStatusTx && bare.ok && show(bare) === 'Other/Hood’s=Closed' && show(d).includes('Driver Side/Window=Closed') && vins.join(',') === 'VIN0,VIN1' && show(e) === 'Other/Hood’s=Closed' && maps.provider === 'waze' && [...disk.keys()].join(',') === 'app:/data/lexy/status.json,app:/data/lexy/unrelated.json' && c.ok && c.status === 0 && c.error !== '' && show(c) === show(b) && show(b) === 'Driver Side/Door=Closed+Unlocked Driver Side/Window=Closed Other/Trunk=Closed+Locked' && b.closuresStaleMs === Date.parse(full.occurrenceDate);
console.log(ok ? 'PASS' : 'FAIL');
db.close();
process.exit(ok ? 0 : 1);
