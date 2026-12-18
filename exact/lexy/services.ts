import { bufferedResponse } from './transport';
import type { NativeModule, SQLCommand, SQLRows, SQLValue } from './app.contract.d.ts';
import type { OAuthStore } from './oauth';

declare function __exact_turn_host(operation: string, payload: string): string;

type Request = Record<string, unknown>;

function nativeRequest(request: Request): Request {
  return JSON.parse(__exact_turn_host('lexy.native', JSON.stringify(request)));
}

export const bundledModule: NativeModule = {
  available: true,
  call: nativeRequest,
  async later(request: Request): Promise<Request> {
    return nativeRequest(request);
  },
  watch(): void {
    throw new Error('Lexy has no native subscriptions. Request a snapshot instead.');
  },
};

export const sessionStore: OAuthStore = {
  beginRefresh(): () => void {
    const id = crypto.randomUUID();
    nativeRequest({ op: 'begin-refresh', id });
    return (): void => {
      nativeRequest({ op: 'end-refresh', id });
    };
  },
  get(name: string): string | null {
    const value: unknown = JSON.parse(__exact_turn_host('secret.get', JSON.stringify({ name })));
    if (value === null || typeof value === 'string') {
      return value;
    }
    throw new Error('The session store returned an invalid value. Check the native secret handler.');
  },
  set(name: string, value: string): void {
    __exact_turn_host('secret.set', JSON.stringify({ name, value }));
  },
  forget(name: string): void {
    __exact_turn_host('secret.forget', JSON.stringify({ name }));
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
          return JSON.parse(__exact_turn_host('database.query', JSON.stringify({ sql, params })));
        },
        async execute(sql: string, params?: SQLValue[]): Promise<void> {
          __exact_turn_host('database.write', JSON.stringify([{ sql, params }]));
        },
        async transaction(commands: SQLCommand[]): Promise<void> {
          __exact_turn_host('database.write', JSON.stringify(commands));
        },
        async close(): Promise<void> {},
      };
    },
  },
  fs: {
    async readdir(path: string): Promise<string[]> {
      return JSON.parse(__exact_turn_host('legacy.list', path));
    },
    async readFile(path: string): Promise<ArrayBuffer> {
      return new Uint8Array(JSON.parse(__exact_turn_host('legacy.read', path))).buffer;
    },
    async rm(path: string): Promise<void> {
      __exact_turn_host('legacy.remove', path);
    },
  },
};

export function readSession(): string {
  return __exact_turn_host('session.read', '');
}

export function replaceSession(value: string): void {
  __exact_turn_host('session.replace', value);
}

type ReadGroup = { group: string; start: { url: string; headers: Record<string, string> }[] };

function headerPairs(input: HeadersInit | undefined): [string, string][] {
  const pairs: [string, string][] = [];
  new Headers(input).forEach((value, key): void => {
    pairs.push([key, value]);
  });
  return pairs;
}

export const isBundledHost = typeof __exact_turn_host === 'function';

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
  const reply = JSON.parse(__exact_turn_host('lexy.http', payload));
  if (reply.status >= 300 && reply.status < 400 && init.redirect !== 'manual') {
    throw new TypeError('The server returned an unexpected redirect. Check the configured endpoint.');
  }
  return bufferedResponse(reply.status, reply.body, reply.headers);
}
