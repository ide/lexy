// The app's native module, and what the tests use of Bun's and Node's, whose types are packages that this app does not install
declare module 'local/lexy-host' {
  type Secret = { name: string; value: string | null; error: string | null };
  export function beginTurn(): Promise<{ token: string; session: string; secrets: Secret[] }>;
  export function request(args: { token: string; operation: string; payload: string }): Promise<{ ok: boolean; body: string; error: string }>;
  export function endTurn(args: { token: string; session: string }): Promise<boolean>;
}

declare module 'bun:test' {
  export const mock: { module(name: string, make: () => object): void };
  export function test(name: string, run: () => void | Promise<void>): void;
}

declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string): asserts value;
  namespace assert {
    function deepEqual(actual: unknown, expected: unknown, message?: string): void;
    function equal(actual: unknown, expected: unknown, message?: string): void;
    function fail(message?: string): never;
    function match(value: string, pattern: RegExp, message?: string): void;
    function notEqual(actual: unknown, expected: unknown, message?: string): void;
    function rejects(work: Promise<unknown>, pattern?: RegExp): Promise<void>;
  }
  export default assert;
}

declare module 'node:crypto' {
  export function createHash(name: string): { update(value: string): { digest(encoding: 'hex' | 'base64url'): string } };
}

declare module 'node:fs' {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
}

declare module 'node:path' {
  export function resolve(...parts: string[]): string;
}

declare module 'node:sqlite' {
  export type SQLInputValue = null | number | bigint | string | Uint8Array;
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: SQLInputValue[]): unknown[];
      columns(): { name: string }[];
      run(...params: SQLInputValue[]): void;
      setReturnArrays(enabled: boolean): void;
    };
  }
}

declare const Buffer: {
  from(value: string | Uint8Array, encoding?: 'base64url'): Uint8Array<ArrayBuffer> & { toString(encoding?: 'base64url' | 'hex' | 'utf8'): string };
};

declare function setImmediate(work: () => void): void;

interface ImportMeta { dirname: string }
