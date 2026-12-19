import { beginTurn, endTurn, request as hostRequest } from 'local/lexy-host';
import { bufferedResponse } from './transport';
import type { NativeModule, SQLCommand, SQLRows, SQLValue } from './app.contract.d.ts';
import type { OAuthStore } from './oauth';

declare function __exact_turn_host(operation: string, payload: string): string;

type Request = Record<string, unknown>;
type SecretSlot = { value: string | null; error: string | null };

let activeTurnToken = '';
let turnSecrets = new Map<string, SecretSlot>();

export const isBundledHost = typeof __exact_turn_host === 'function';

export async function beginHostTurn(): Promise<string> {
  const snapshot = await beginTurn();
  activeTurnToken = snapshot.token;
  turnSecrets = new Map(
    snapshot.secrets.map((entry): [string, SecretSlot] => [
      entry.name,
      { value: entry.value, error: entry.error },
    ]),
  );
  return snapshot.session;
}

export async function endHostTurn(session: string): Promise<void> {
  const token = activeTurnToken;
  activeTurnToken = '';
  turnSecrets = new Map();
  if (token) {
    await endTurn({ token, session });
  }
}

async function hostCall(operation: string, payload: string): Promise<string> {
  const reply = await hostRequest({ token: activeTurnToken, operation, payload });
  if (!reply.ok) {
    throw new Error(reply.error || `Native host request ${operation} failed.`);
  }
  return reply.body;
}

async function nativeRequest(request: Request): Promise<Request> {
  return JSON.parse(await hostCall('lexy.native', JSON.stringify(request)));
}

export const bundledModule: NativeModule = {
  available: true,
  call(): Request {
    throw new Error('Use async native.later on the bundled host.');
  },
  async later(request: Request): Promise<Request> {
    return nativeRequest(request);
  },
  watch(): void {
    throw new Error('Lexy has no native subscriptions. Request a snapshot instead.');
  },
};

export const sessionStore: OAuthStore = {
  async beginRefresh(): Promise<() => Promise<void>> {
    const id = crypto.randomUUID();
    await nativeRequest({ op: 'begin-refresh', id });
    return async (): Promise<void> => {
      await nativeRequest({ op: 'end-refresh', id });
    };
  },
  get(name: string): string | null {
    const slot = turnSecrets.get(name);
    if (!slot) {
      throw new Error(
        'The app couldn’t access its session in Keychain (-50). Unlock the device and try again. If this persists, check the app’s secret permissions.',
      );
    }
    if (slot.error) {
      throw new Error(slot.error);
    }
    return slot.value;
  },
  async set(name: string, value: string): Promise<void> {
    await hostCall('secret.set', JSON.stringify({ name, value }));
    turnSecrets.set(name, { value, error: null });
  },
  async forget(name: string): Promise<void> {
    await hostCall('secret.forget', JSON.stringify({ name }));
    turnSecrets.set(name, { value: null, error: null });
  },
};

export interface LexyDatabase {
  query(sql: string, params?: SQLValue[]): Promise<SQLRows>;
  execute(sql: string, params?: SQLValue[]): Promise<unknown>;
  transaction(commands: SQLCommand[]): Promise<unknown>;
  close(): Promise<void>;
}

export interface LexyStorage {
  sqlite: { open(path: string): Promise<LexyDatabase> };
  fs: {
    readdir(path: string): Promise<string[]>;
    readFile(path: string): Promise<ArrayBuffer>;
    rm(path: string): Promise<void>;
  };
}

export const bundledStorage: LexyStorage = {
  sqlite: {
    async open(path: string): Promise<LexyDatabase> {
      if (path !== 'app:/data/lexy.db') {
        throw new Error('Lexy can only open its declared database. Check the storage path.');
      }
      // Each request owns its connection through commit or rollback.
      return {
        async query(sql: string, params?: SQLValue[]): Promise<SQLRows> {
          return JSON.parse(await hostCall('database.query', JSON.stringify({ sql, params })));
        },
        async execute(sql: string, params?: SQLValue[]): Promise<void> {
          await hostCall('database.write', JSON.stringify([{ sql, params }]));
        },
        async transaction(commands: SQLCommand[]): Promise<void> {
          await hostCall('database.write', JSON.stringify(commands));
        },
        async close(): Promise<void> {},
      };
    },
  },
  fs: {
    async readdir(path: string): Promise<string[]> {
      return JSON.parse(await hostCall('legacy.list', path));
    },
    async readFile(path: string): Promise<ArrayBuffer> {
      return new Uint8Array(JSON.parse(await hostCall('legacy.read', path))).buffer;
    },
    async rm(path: string): Promise<void> {
      await hostCall('legacy.remove', path);
    },
  },
};

type ReadGroup = { group: string; start: { url: string; headers: Record<string, string> }[] };

function headerPairs(input: HeadersInit | undefined): [string, string][] {
  const pairs: [string, string][] = [];
  new Headers(input).forEach((value, key): void => {
    pairs.push([key, value]);
  });
  return pairs;
}

export async function requestHTTP(url: string, init: RequestInit, reads?: ReadGroup): Promise<Response> {
  if (!isBundledHost) {
    return fetch(url, init);
  }
  if (init.body != null && typeof init.body !== 'string') {
    throw new TypeError('Lexy sends JSON or form data. Encode the request body as text.');
  }
  const payload = JSON.stringify({
    url,
    method: init.method ?? 'GET',
    headers: headerPairs(init.headers),
    body: init.body,
    timeout: init.exactTimeout ?? 15000,
    group: reads?.group,
    start: reads?.start.map(read => ({ url: read.url, headers: headerPairs(read.headers) })),
  });
  const reply = JSON.parse(await hostCall('lexy.http', payload));
  if (reply.status >= 300 && reply.status < 400 && init.redirect !== 'manual') {
    throw new TypeError('The server returned an unexpected redirect. Check the configured endpoint.');
  }
  return bufferedResponse(reply.status, reply.body, reply.headers);
}
