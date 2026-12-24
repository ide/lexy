// Exhaustively checks the real sparse-closure folder (exact/lexy/closures.ts) across full, sparse, out-of-order and
// Trip Details snapshots for two vehicles.
import { mergeClosures, type HeldClosure, type Section } from '../../lexy/closures.ts';

type Vin = 'VIN1' | 'VIN2';
type Time = 1 | 2;
type SnapshotKind = 'full-closed-locked' | 'full-open-unlocked' | 'locks-only-locked' | 'position-only-open' | 'trip-only';

let rowsA: HeldClosure[] = [];
let rowsB: HeldClosure[] = [];
let commandMismatch = false;
let staleMismatch = false;
let tripMissing = false;
let mutatedPrior = false;

function snapshotFor(kind: SnapshotKind, at: Time): Section[] {
  switch (kind) {
    case 'full-closed-locked':
      return [{ category: 'Driver Side', section: 'Door', values: ['Closed', 'Locked'], at }];
    case 'full-open-unlocked':
      return [{ category: 'Driver Side', section: 'Door', values: ['Open', 'Unlocked'], at }];
    case 'locks-only-locked':
      return [{ category: 'Driver Side', section: 'Door', values: ['Locked'], at }];
    case 'position-only-open':
      return [{ category: 'Driver Side', section: 'Door', values: ['Open'], at }];
    case 'trip-only':
      return [{ category: 'Trip Details', section: 'Trip A', values: ['12.3 miles'], at }];
  }
}

export function receiveSnapshot(vin: Vin, at: Time, kind: SnapshotKind): void {
  // Break VIN symmetry so VIN1 explores every sparse/out-of-order folding state while VIN2 exercises isolation and SQL binding
  if (vin === 'VIN2' && (at !== 1 || (kind !== 'full-closed-locked' && kind !== 'trip-only'))) {
    return;
  }
  const prior = vin === 'VIN1' ? rowsA : rowsB;
  const priorPositionAt = prior[0]?.position?.at ?? 0;
  const priorLockAt = prior[0]?.lock?.at ?? 0;
  const reported = snapshotFor(kind, at);
  const result = mergeClosures(vin, prior, at, reported);
  if ((prior[0]?.position?.at ?? 0) !== priorPositionAt || (prior[0]?.lock?.at ?? 0) !== priorLockAt) {
    mutatedPrior = true;
  }
  if (vin === 'VIN1') {
    rowsA = result.rows;
  } else {
    rowsB = result.rows;
  }
  // Every SQL command must target the active VIN and cover every persisted closure row
  if (result.commands.length !== result.rows.length || result.commands.some(command => command.params?.[0] !== vin)) {
    commandMismatch = true;
  }
  // Independently derive expected staleness from the persisted rows rather than trusting result.sections
  const oldestPerRow = result.rows.map(row => {
    const times: number[] = [];
    if (row.position) {
      times.push(row.position.at);
    }
    if (row.lock) {
      times.push(row.lock.at);
    }
    return Math.min(...times);
  });
  const staleTimes = oldestPerRow.filter(seenAt => seenAt > 0 && seenAt < at);
  const expectedStale = staleTimes.length > 0 ? Math.min(...staleTimes) : 0;
  if (result.staleMs !== expectedStale) {
    staleMismatch = true;
  }
  if (kind === 'trip-only' && !result.sections.some(section => section.category === 'Trip Details' && section.section === 'Trip A')) {
    tripMissing = true;
  }
}

/** SQL writes always bind every persisted closure row to its own VIN and `mergeClosures` does not mutate `prior` */
export function commandsBoundToVin(): boolean {
  return !commandMismatch && !mutatedPrior;
}

/** Folding a snapshot for one car never alters the other car's closure rows */
/** @always */
export function vinIsolation(prev: { rowsA: HeldClosure[]; rowsB: HeldClosure[] }): boolean {
  const sameRow = (left: HeldClosure | undefined, right: HeldClosure | undefined): boolean => (
    left?.position?.value === right?.position?.value
    && left?.position?.at === right?.position?.at
    && left?.lock?.value === right?.lock?.value
    && left?.lock?.at === right?.lock?.at
  );
  const changedA = prev.rowsA.length !== rowsA.length || !sameRow(prev.rowsA[0], rowsA[0]);
  const changedB = prev.rowsB.length !== rowsB.length || !sameRow(prev.rowsB[0], rowsB[0]);
  return !(changedA && changedB);
}

/** Once a door's position or lock is known, neither disappears nor moves backward in time */
/** @always */
export function monotonicAndRetained(prev: { rowsA: HeldClosure[]; rowsB: HeldClosure[] }): boolean {
  const check = (before: HeldClosure[], after: HeldClosure[]): boolean => {
    for (const oldRow of before) {
      const nextRow = after.find(row => row.category === oldRow.category && row.section === oldRow.section);
      if (!nextRow) {
        return false;
      }
      if (oldRow.position && (!nextRow.position || nextRow.position.at < oldRow.position.at)) {
        return false;
      }
      if (oldRow.lock && (!nextRow.lock || nextRow.lock.at < oldRow.lock.at)) {
        return false;
      }
    }
    return true;
  };
  return check(prev.rowsA, rowsA) && check(prev.rowsB, rowsB);
}

/** `staleMs` is 0 when every persisted row is at least as fresh as `at`, else the oldest stale reading time */
export function staleTimestampExact(): boolean {
  return !staleMismatch;
}

/** Trip Details pass through into the output without entering persisted closure rows */
export function tripsPassThroughWithoutPersisting(): boolean {
  return !tripMissing && [...rowsA, ...rowsB].every(row => row.category !== 'Trip Details');
}
