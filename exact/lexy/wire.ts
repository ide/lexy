// Readers for JSON whose shape Lexus decides. Each answers an empty value for what it cannot use.

export type Json = Record<string, unknown>;

export const record = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function text(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' ? String(value) : '';
}

/** Lexus sends some readings as text, such as "272.1 miles" */
export function number(value: unknown): number {
  const parsed = typeof value === 'string' ? parseFloat(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
}

/** Whether `value` is a reading, which `number` cannot tell from a missing one */
export function hasReading(value: unknown): boolean {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
}

/** An ISO 8601 time in epoch milliseconds, since Contract parses no dates */
export function epochMs(value: unknown): number {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

export function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Base64url without padding (RFC 4648 §5) of a string whose characters are bytes */
export const toBase64url = (bytes: string): string => btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromBase64url = (encoded: string): string => atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
