import type { OAuthStore } from './oauth';

declare function __exact_turn_host(operation: string, payload: string): string;

export const sessionStore: OAuthStore = {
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
