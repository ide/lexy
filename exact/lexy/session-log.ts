// What the session did, and what the screens showed around it (Settings → Developer Tools → Session). Signing out leaves
// it, so a sign-out can be explained afterwards. It holds no token, only the first hex digits of a token's SHA-256, which
// tell whether two are the same.
import type { Args, Result, SQLCommand } from './app.contract.d.ts';
import { withDatabase } from './database';
import type { OAuthEvent } from './oauth';
import { turn } from './turn';
import { number, text } from './wire';

// Entries that explain the screens, not the session. They have a bound of their own, so they never push out the others.
const DIAGNOSTICS = "kind IN ('vehicle state', 'performance data', 'background refresh')";
// Only earlier builds wrote 'sign-in shown'
const SIGNED_OUT = "'signed out', 'session deleted', 'sign-in shown', 'no saved session'";
const TRIMS = [keepNewest(DIAGNOSTICS, 100), keepNewest(`NOT ${DIAGNOSTICS}`, 200)];

/** Adds an entry. A failed write is ignored, so a caller waits for it only when the app may be suspended after. */
export async function logSession(at: number, kind: string, detail: string): Promise<void> {
  await write({ sql: 'INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)', params: [at, kind, detail] });
}

/** Logs that the Keychain holds no session, unless the log already says why */
export async function logMissingSession(at: number): Promise<void> {
  await write({
    sql: `INSERT INTO session_log (at, kind, detail) SELECT ?, 'no saved session', 'the Keychain held no session'
      WHERE coalesce((SELECT kind FROM session_log WHERE kind IN ('signed in', 'refreshed', ${SIGNED_OUT}) ORDER BY id DESC LIMIT 1), '') NOT IN (${SIGNED_OUT})`,
    params: [at],
  });
}

export function logEvent(event: OAuthEvent): void {
  void logSession(turn.latestAt, ...worded(event));
}

function worded(event: OAuthEvent): [kind: string, detail: string] {
  switch (event.type) {
    case 'signed-in':
      return ['signed in', `refresh token ${event.token}`];
    case 'refreshed':
      return ['refreshed', `sent ${event.sent}, got ${event.sent === event.got ? 'the same token' : event.got}; the access token lasts ${event.expiresIn} s`];
    case 'refresh-failed': {
      const reply = event.status ? `HTTP ${event.status}` : 'an unusable reply';
      const why = event.code === 'network'
        ? 'no reply: the request was cut off or failed, and may have reached Lexus'
        : [reply, codeOf(event.code)].filter(Boolean).join(' ');
      return ['refresh failed', `sent ${event.sent}; ${why}`];
    }
    case 'ended':
      return ['session deleted', `the session ended (${codeOf(event.code) || 'unknown'})`];
    case 'refused':
      return ['request refused', `HTTP ${event.status} on ${new URL(event.url).pathname}`];
    case 'signed-out':
      return ['signed out', 'from Settings'];
  }
}

export function logVehicleState(...[route, scenario, visibility, online, warning, garagePending, statusPending, garageOK, garageCode, statusCode, statusError, fetchedMs, at]: Args<'logVehicleState'>): Result<'logVehicleState'> {
  const vehicle = garagePending ? 'pending' : garageOK ? 'ready' : 'failed';
  const status = statusPending ? 'pending' : statusError ? 'failed' : 'ready';
  const age = fetchedMs > 0 ? `${Math.max(0, Math.round(at - fetchedMs))} ms` : 'unknown';
  void logSession(at, 'vehicle state', `screen=${route}; data=${scenario}; page=${visibility}; online=${online}; warning=${warning || 'none'}; vehicle=${vehicle} (${httpStatus(garageCode)}); status=${status} (${httpStatus(statusCode)}); data age=${age}`);
  return { ok: true, status: 200, error: '' };
}

export async function sessionLog(): Promise<Result<'sessionLog'>> {
  try {
    const { rows } = await withDatabase(db => db.query('SELECT at, kind, detail FROM session_log ORDER BY id DESC'));
    const events = rows.map(([at, kind, detail]) => ({ at: number(at), kind: text(kind), detail: text(detail) }));
    const signedIn = events.find(({ kind }) => kind === 'signed in');
    const refreshes = (signedIn ? events.slice(0, events.indexOf(signedIn)) : events).filter(({ kind }) => kind === 'refreshed');
    return { signedInAt: signedIn?.at ?? 0, refreshes: refreshes.length, lastRefreshAt: refreshes[0]?.at ?? 0, records: JSON.stringify(events) };
  } catch {
    return { signedInAt: 0, refreshes: 0, lastRefreshAt: 0, records: '' };
  }
}

/** Words a reply's status, 0 for no reply or one that Lexy could not use */
export const httpStatus = (status: number): string => (status ? `HTTP ${status}` : 'no HTTP status');

async function write(insert: SQLCommand): Promise<void> {
  await withDatabase(db => db.write([insert, ...TRIMS])).catch(() => undefined);
}

function keepNewest(which: string, count: number): SQLCommand {
  return { sql: `DELETE FROM session_log WHERE ${which} AND id NOT IN (SELECT id FROM session_log WHERE ${which} ORDER BY id DESC LIMIT ${count})` };
}

// The provider's error code, only when it looks like one
const codeOf = (code: string): string => (/^[a-z_]{1,40}$/.test(code) ? code : '');
