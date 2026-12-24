import type { OAuthRetries } from './oauth';

/** The reads that a vehicle's screens ask for together (`groupReads` in lexus.ts) */
export interface Snapshot {
  vin: string;
  group: string;
  remaining: { url: string; headers: Record<string, string> }[];
  started: boolean;
}

/**
 * What one call keeps for the next. Each call runs in a realm of its own, and the host carries this between them in
 * memory: never to disk, and never to Contract, which may show any answer it is given. After an update the new code
 * reads what the old code kept, so a field keeps its name and shape.
 */
export const turn = {
  databaseReady: false,
  /** When this launch began, in epoch milliseconds */
  runtimeLaunchAt: 0,
  /** The latest time a source was given, which the session log and the demo take as now */
  latestAt: 0,
  /** The token of a finished sign-in tree, which signs in as the person, until the same attempt's authorization */
  sso: { attempt: -1, token: '' },
  /** The identity host's cookies, for one sign-in */
  cookies: [] as [string, string][],
  snapshot: undefined as Snapshot | undefined,
  retries: { refused: [], revocations: [] } as OAuthRetries,
};

/** Resources ask with the time they were keyed by, which can be earlier than the last one's */
export function saw(at: number): void {
  turn.latestAt = Math.max(turn.latestAt, at);
}
