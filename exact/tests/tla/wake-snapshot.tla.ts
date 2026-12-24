// Models app.contract's car-wake policy and background snapshot adoption:
// - launch and foreground returns read Lexus's cache without waking the car and do not retry a fresh 401 on resume
// - sign-in wakes the car once (`primeOnSignIn`), canceled if a manual pull wakes it first
// - background refresh snapshots (`bgFresh`) adopt only matching-VIN readings strictly newer than live status.

type Vin = 'A' | 'B';
type RefreshTrigger = 'launch' | 'foreground' | 'sign-in' | 'pull';
type StatusCode = 200 | 401 | 500;

let session = 1;
let visibility: 'visible' | 'hidden' = 'visible';
let resumeDue = false;
let primeOnSignIn = false;
let signInWakes = 0;

let liveVin: Vin = 'A';
let liveFetchedAt: 1 | 2 = 1;
let bgVin: '' | Vin = '';
let bgFetchedAt: 0 | 1 | 2 = 0;
let lastStatusCode: StatusCode = 200;
let statusMinuteStale = false;

let lastTrigger: RefreshTrigger = 'launch';
let lastRefreshWokeCar = false;
let cacheReadParity = false;

function bgFresh(): boolean {
  return bgVin !== '' && bgVin === liveVin && bgFetchedAt > liveFetchedAt;
}

function shownSourceVin(): Vin {
  return bgFresh() ? (bgVin as Vin) : liveVin;
}

function shownFetchedAt(): number {
  return bgFresh() ? bgFetchedAt : liveFetchedAt;
}

/** Fresh sign-in starts a new session and arms a single car wake once the first dashboard reads settle */
export function finishSignIn(vin: Vin): void {
  if (session >= 2 || primeOnSignIn) {
    return;
  }
  session = session + 1;
  liveVin = vin;
  liveFetchedAt = 1;
  bgVin = '';
  bgFetchedAt = 0;
  lastStatusCode = 200;
  statusMinuteStale = false;
  primeOnSignIn = true;
  signInWakes = 0;
  lastTrigger = 'sign-in';
  lastRefreshWokeCar = false;
}

/** `signInReport` task wakes the car once after sign-in unless a pull already cleared `primeOnSignIn` */
/** @fair */
export function runSignInPrime(): void {
  if (visibility !== 'visible' || !primeOnSignIn) {
    return;
  }
  primeOnSignIn = false;
  signInWakes = signInWakes + 1;
  lastTrigger = 'sign-in';
  lastRefreshWokeCar = true;
}

/** Manual pull on Status wakes the car and cancels any pending sign-in wake */
export function pullToRefresh(): void {
  if (visibility !== 'visible') {
    return;
  }
  primeOnSignIn = false;
  lastTrigger = 'pull';
  lastRefreshWokeCar = true;
}

/** App goes to background or returns to foreground (`pageChanged`) */
export function setVisibility(next: 'visible' | 'hidden'): void {
  if (next === visibility) {
    return;
  }
  visibility = next;
  if (next === 'visible') {
    resumeDue = true;
  }
}

/** Status ages past the 60 s cache threshold */
export function markStatusStale(): void {
  if (statusMinuteStale) {
    return;
  }
  statusMinuteStale = true;
}

/** `tick` handles `resumeDue`: reads cache when stale or non-401 failure, never wakes the car */
/** @fair */
export function resumeTick(): void {
  if (visibility !== 'visible' || !resumeDue || primeOnSignIn) {
    return;
  }
  resumeDue = false;
  lastTrigger = 'foreground';
  lastRefreshWokeCar = false;
  if (statusMinuteStale || (lastStatusCode !== 200 && lastStatusCode !== 401)) {
    cacheReadParity = !cacheReadParity;
    statusMinuteStale = false;
  }
}

/** Live status read updates the cached status code and timestamp */
export function receiveLiveStatus(code: StatusCode, fetchedAt: 1 | 2): void {
  const nextFetched = code === 200 && fetchedAt >= liveFetchedAt ? fetchedAt : liveFetchedAt;
  const nextStale = code === 200 && fetchedAt >= liveFetchedAt ? false : statusMinuteStale;
  if (code === lastStatusCode && nextFetched === liveFetchedAt && nextStale === statusMinuteStale) {
    return;
  }
  lastStatusCode = code;
  liveFetchedAt = nextFetched;
  statusMinuteStale = nextStale;
}

/**
 * Background refresh writes a saved snapshot for the account's saved car (`liveVin`) while hidden, and `bgSaved` loads
 * it on return. SQLite keeps the newest reading, so an older snapshot never overwrites a newer one for the same VIN.
 */
export function receiveBackgroundSnapshot(fetchedAt: 1 | 2): void {
  if (bgVin === liveVin && fetchedAt <= bgFetchedAt) {
    return;
  }
  bgVin = liveVin;
  bgFetchedAt = fetchedAt;
}

/** Account switches to another vehicle; any prior `bgSaved` snapshot lingers until the next background read */
export function switchVehicle(vin: Vin): void {
  if (vin === liveVin) {
    return;
  }
  liveVin = vin;
  liveFetchedAt = 1;
  lastStatusCode = 200;
  statusMinuteStale = false;
}

/** Launch and foreground returns never wake the car */
export function neverWakesOnLaunchOrReturn(): boolean {
  return (lastTrigger !== 'launch' && lastTrigger !== 'foreground') || !lastRefreshWokeCar;
}

/** Sign-in wakes the car at most once per session, even when interleaved with manual pulls */
export function signInWakesAtMostOnce(): boolean {
  return signInWakes <= 1;
}

/** Returning to foreground never auto-retries a 401 session failure while status is fresh */
/** @always */
export function resumeNeverRetriesFresh401(prev: {
  resumeDue: boolean;
  statusMinuteStale: boolean;
  lastStatusCode: StatusCode;
  cacheReadParity: boolean;
}): boolean {
  if (prev.resumeDue && !resumeDue && !prev.statusMinuteStale && prev.lastStatusCode === 401) {
    return cacheReadParity === prev.cacheReadParity;
  }
  return true;
}

/** Displayed status always belongs to the active vehicle, even when a prior vehicle's `bgSaved` is fresher */
export function backgroundSnapshotSameVin(): boolean {
  return shownSourceVin() === liveVin;
}

/** Within one session and vehicle, live and background snapshots never rewind displayed freshness */
/** @always */
export function freshnessNeverRewinds(prev: {
  session: number;
  liveVin: Vin;
  liveFetchedAt: 1 | 2;
  bgVin: '' | Vin;
  bgFetchedAt: 0 | 1 | 2;
}): boolean {
  if (prev.session === session && prev.liveVin === liveVin) {
    const prevShown = prev.bgVin !== '' && prev.bgVin === prev.liveVin && prev.bgFetchedAt > prev.liveFetchedAt
      ? prev.bgFetchedAt
      : prev.liveFetchedAt;
    return shownFetchedAt() >= prevShown;
  }
  return true;
}
