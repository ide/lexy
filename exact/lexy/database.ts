// What Lexy keeps between launches, in one SQLite database: the account's cars, each car's last good readings, its doors
// and windows folded over earlier snapshots, the person's choices, the session log, and the evidence and queue of
// problem reports. Signing out empties what came from the account.
import type { SQLCommand } from './app.contract.d.ts';
import { host, type Database } from './host';
import { turn } from './turn';
import { list, number, parse, record, text, type Json } from './wire';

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

let queue: Promise<unknown> = Promise.resolve();

/** Runs `work` after the work before it, since the host may finish requests made at once in any order */
export function withDatabase<T>(work: (database: Database) => Promise<T>): Promise<T> {
  const run = queue.then(async (): Promise<T> => {
    if (!turn.databaseReady) {
      await prepare();
      turn.databaseReady = true;
    }
    return work(host.database);
  });
  queue = run.catch(() => undefined);
  return run;
}

export async function choice(key: string): Promise<string | null> {
  const found = await withDatabase(db => db.query('SELECT value FROM choices WHERE key = ?', [key])).catch(() => null);
  return found?.rows.length ? String(found.rows[0][0]) : null;
}

/** Throws when the write fails, so that the mutation fails and the screen stops showing the choice */
export async function choose(key: string, value: string): Promise<void> {
  await withDatabase(db => db.write([choiceRow(key, value)]));
}

/** Keeps a value that the app can do without */
export async function remember(key: string, value: string): Promise<void> {
  await choose(key, value).catch(() => undefined);
}

export const choiceRow = (key: string, value: string): SQLCommand => ({ sql: 'INSERT OR REPLACE INTO choices VALUES (?, ?)', params: [key, value] });

async function prepare(): Promise<void> {
  const db = host.database;
  await db.write(SCHEMA);
  const version = Number((await db.query('PRAGMA user_version')).rows[0]?.[0] ?? 0);
  if (version < 1) {
    const imported = await legacyRows();
    await db.write([...imported.rows, { sql: 'PRAGMA user_version = 1' }]);
    for (const file of imported.files) {
      await host.files.remove(file).catch(() => undefined);
    }
  }
}

// Move in what builds before the database kept, one JSON file for each kind. A file that cannot be read stays.
async function legacyRows(): Promise<{ rows: SQLCommand[]; files: string[] }> {
  const present = await host.files.list().catch((): string[] => []);
  const rows: SQLCommand[] = [];
  const files: string[] = [];
  const read = async (key: string): Promise<string | null> => {
    if (!present.includes(`${key}.json`)) {
      return null;
    }
    return host.files.read(`${key}.json`).then(bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)).catch(() => null);
  };
  const readJson = async (key: string): Promise<Json> => record(parse((await read(key)) ?? ''));
  const keep = (key: string, found: SQLCommand[]): void => {
    if (found.length) {
      rows.push(...found);
      files.push(`${key}.json`);
    }
  };

  const garage = await readJson('garage');
  keep('garage', list(record(garage.answer).cars).map(record).filter(car => text(car.vin)).map((car, position) => ({
    sql: 'INSERT OR REPLACE INTO cars VALUES (?, ?, ?, ?)', params: [text(garage.vin), text(car.vin), position, JSON.stringify(car)],
  })));
  for (const kind of ['status', 'tires', 'engine', 'spec', 'services', 'climate']) {
    const kept = await readJson(kind);
    keep(kind, text(kept.vin) && kept.answer
      ? [{ sql: 'INSERT OR REPLACE INTO readings VALUES (?, ?, ?)', params: [text(kept.vin), kind, JSON.stringify(kept.answer)] }]
      : []);
  }
  const closures = await readJson('closures');
  keep('closures', Object.values(record(closures.rows)).map(record).map((row, i) => {
    const position = record(row.position), lock = record(row.lock);
    return {
      sql: 'INSERT OR REPLACE INTO closures VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [
        text(closures.vin), text(row.category), text(row.section), number(row.order ?? i),
        text(position.value) || null, position.value ? number(position.at) : null, text(lock.value) || null, lock.value ? number(lock.at) : null,
      ],
    };
  }));
  for (const key of ['maps', 'observe-cleared']) {
    const value = await read(key);
    keep(key, value === null ? [] : [choiceRow(key, value)]);
  }
  return { rows, files };
}
