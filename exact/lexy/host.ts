// What the app reaches outside JavaScript: the Keychain, SQLite, HTTP and UIKit, through modules/lexy-host
import { beginTurn, endTurn, request as hostRequest } from 'local/lexy-host';
import type { SQLCommand, SQLRows, SQLValue } from './app.contract.d.ts';
import type { OAuthStore } from './oauth';
import type { Json } from './wire';

export interface Host {
  /** Waits until no other call is running, then answers what the last one kept (turn.ts) */
  begin(): Promise<string>;
  end(memory: string): Promise<void>;
  keychain: OAuthStore;
  database: Database;
  files: Files;
  native(request: Json): Promise<Json>;
  send(url: string, request: Request, reads?: ReadGroup): Promise<Reply>;
}

export interface Database {
  query(sql: string, params?: SQLValue[]): Promise<SQLRows>;
  /** Runs the commands in one transaction */
  write(commands: SQLCommand[]): Promise<void>;
}

/** The files that builds before the database kept, by name */
export interface Files {
  list(): Promise<string[]>;
  read(name: string): Promise<Uint8Array>;
  remove(name: string): Promise<void>;
}

export interface Request {
  method?: 'GET' | 'POST' | 'PUT';
  headers: Record<string, string>;
  body?: string;
  /** For the whole exchange, in milliseconds */
  timeout?: number;
  /** Answer a redirect as it is; any other request fails on one */
  redirect?: 'manual';
  /** The Keychain item of the session that this renews. The host keeps the reply's refresh token there before it answers, also when Exact has dropped this script. */
  renews?: string;
}

export interface Reply {
  status: number;
  /** By lowercase name */
  headers: Record<string, string | undefined>;
  body: string;
}

export type Send = (url: string, request: Request) => Promise<Reply>;

/** Reads that go out together with the first of them. Each one's own request then claims its reply. */
export interface ReadGroup {
  group: string;
  start: { url: string; headers: Record<string, string> }[];
}

export const succeeded = ({ status }: Reply): boolean => status >= 200 && status < 300;

const LEGACY_FOLDER = 'app:/data/lexy';
let token = '';
// The Keychain items as they were when the turn began, with what this call wrote since
let secrets = new Map<string, { value: string | null; error: string | null }>();

export let host: Host = {
  async begin(): Promise<string> {
    const turn = await beginTurn();
    token = turn.token;
    secrets = new Map(turn.secrets.map(({ name, value, error }) => [name, { value, error }]));
    return turn.session;
  },
  async end(session: string): Promise<void> {
    await endTurn({ token, session });
  },
  keychain: {
    get(name: string): string | null {
      const secret = secrets.get(name);
      if (secret?.error) {
        throw new Error(secret.error);
      }
      return secret?.value ?? null;
    },
    async set(name: string, value: string): Promise<void> {
      await call('secret.set', JSON.stringify({ name, value }));
      secrets.set(name, { value, error: null });
    },
    async forget(name: string): Promise<void> {
      await call('secret.forget', JSON.stringify({ name }));
      secrets.set(name, { value: null, error: null });
    },
  },
  database: {
    async query(sql: string, params?: SQLValue[]): Promise<SQLRows> {
      return JSON.parse(await call('database.query', JSON.stringify({ sql, params })));
    },
    async write(commands: SQLCommand[]): Promise<void> {
      await call('database.write', JSON.stringify(commands));
    },
  },
  files: {
    async list(): Promise<string[]> {
      return JSON.parse(await call('legacy.list', LEGACY_FOLDER));
    },
    async read(name: string): Promise<Uint8Array> {
      return new Uint8Array(JSON.parse(await call('legacy.read', `${LEGACY_FOLDER}/${name}`)));
    },
    async remove(name: string): Promise<void> {
      await call('legacy.remove', `${LEGACY_FOLDER}/${name}`);
    },
  },
  native,
  async send(url: string, request: Request, reads?: ReadGroup): Promise<Reply> {
    const reply: Reply = JSON.parse(await call(request.renews === undefined ? 'lexy.http' : 'lexy.renew', JSON.stringify({
      url,
      method: request.method ?? 'GET',
      headers: pairs(request.headers),
      body: request.body,
      timeout: request.timeout ?? 15_000,
      item: request.renews,
      group: reads?.group,
      start: reads?.start.map(read => ({ url: read.url, headers: pairs(read.headers) })),
    })));
    if (reply.status >= 300 && reply.status < 400 && request.redirect !== 'manual') {
      throw new TypeError('The server returned an unexpected redirect. Check the configured endpoint.');
    }
    return reply;
  },
};

/** Stands in for the device in a check */
export function installHost(other: Host): void {
  host = other;
}

async function native(request: Json): Promise<Json> {
  return JSON.parse(await call('lexy.native', JSON.stringify(request)));
}

async function call(operation: string, payload: string): Promise<string> {
  const reply = await hostRequest({ token, operation, payload });
  if (!reply.ok) {
    throw new Error(reply.error || `Native host request ${operation} failed.`);
  }
  return reply.body;
}

function pairs(headers: Record<string, string>): [string, string][] {
  const found: [string, string][] = [];
  new Headers(headers).forEach((value, name): void => {
    found.push([name, value]);
  });
  return found;
}
