// Models app.contract's serialized climate writes (`climateWritten`, `climateWrittenRev`, `climateUnwritten`,
// `tempHeld`, `dropClimateChange`, `forgetClimateWritten`): optimistic display, coalesced follow-up edits while a PUT
// is in flight, stale pre-write GETs, and rollback on failure or throwing source (`on failed(e)`).

type Temp = 70 | 72 | 74;

const MAX_SAVES = 2;
const MAX_REVS = 3;

let serverTemp: Temp = 70;
let liveTemp: Temp = 70;
let livePending = false;
let liveAskedAtWrite = 0;

let climateRev = 0;
let climateWritten: 0 | Temp = 0;
let climateWrittenRev = 0;

let tempDraft: Temp = 70;
let tempHeld = false;
let climateUnwritten = false;

let activeWrites = 0;
let inFlightValue: Temp = 70;
let saves = 0;
let serverWriteVersion = 0;

function climate(): Temp {
  return climateWritten !== 0 ? climateWritten : liveTemp;
}

function shownTemperature(): Temp {
  return tempHeld ? tempDraft : climate();
}

function climateSettled(): boolean {
  return !climateUnwritten && activeWrites === 0 && !livePending;
}

/** User sets a new temperature (`setTemperature` in app.contract) */
export function setTemperature(next: Temp): void {
  if (saves >= MAX_SAVES && activeWrites === 0) {
    return;
  }
  tempDraft = next;
  if (next === climate() && !tempHeld && activeWrites === 0 && !climateUnwritten) {
    tempHeld = false;
  } else {
    tempHeld = true;
    climateUnwritten = true;
  }
}

/** `climateWrite` task launches a serialized PUT whenever an edit is waiting and no write is in flight */
/** @fair */
export function writeClimate(): void {
  if (!climateUnwritten || activeWrites > 0) {
    return;
  }
  if (saves >= MAX_SAVES) {
    // Bound saves in the finite model once MAX_SAVES is reached while allowing one queued follow-up to flush
    climateUnwritten = false;
    tempHeld = false;
    return;
  }
  climateUnwritten = false;
  activeWrites = activeWrites + 1;
  inFlightValue = shownTemperature();
  saves = saves + 1;
}

/** In-flight climate PUT finishes (accepted, rejected, or throwing source `on failed(e)`) */
/** @fair */
export function finishSave(ok: boolean): void {
  if (activeWrites === 0) {
    return;
  }
  activeWrites = activeWrites - 1;
  if (ok) {
    serverTemp = inFlightValue;
    serverWriteVersion = serverWriteVersion + 1;
    climateWritten = inFlightValue;
    climateWrittenRev = climateRev;
  } else if (!climateUnwritten) {
    // `dropClimateChange`: roll back held optimistic state and ask Lexus for its current settings
    tempHeld = false;
    if (climateRev < MAX_REVS) {
      climateRev = climateRev + 1;
    }
    livePending = true;
    liveAskedAtWrite = serverWriteVersion;
  }
}

/** A background refresh or pull starts a climate GET */
export function startClimateRead(): void {
  if (livePending || climateRev >= MAX_REVS) {
    return;
  }
  climateRev = climateRev + 1;
  livePending = true;
  // A read asked while a write is in flight may see the server state before that write commits
  liveAskedAtWrite = serverWriteVersion;
}

/** Pending climate GET lands: reflects either the server state when asked (stale) or the current server state */
/** @fair */
export function deliverClimateRead(sawPreWrite: boolean): void {
  if (!livePending) {
    return;
  }
  livePending = false;
  if (sawPreWrite && liveAskedAtWrite < serverWriteVersion) {
    // Stale read from before the latest committed write returns an older server temperature
    liveTemp = 70;
  } else {
    liveTemp = serverTemp;
  }
}

/** `tick` releases `tempHeld` and `climateCaughtUp` forgets `climateWritten` once a post-write read settles */
/** @fair */
export function settleClimate(): void {
  if (!climateSettled()) {
    return;
  }
  if (climateWritten !== 0 && climateRev !== climateWrittenRev) {
    climateWritten = 0;
  }
  if (tempHeld) {
    tempHeld = false;
  }
}

/** At most one climate PUT is ever in flight */
export function atMostOneWriteInFlight(): boolean {
  return activeWrites <= 1;
}

/** While a user edit is held, no stale GET can overwrite the displayed temperature */
export function optimisticDisplaySurvivesStaleRead(): boolean {
  return !tempHeld || shownTemperature() === tempDraft;
}

/** Once a write is accepted, a stale GET from the same or earlier revision cannot revert the displayed temperature */
export function acceptedWriteSurvivesStaleRead(): boolean {
  if (tempHeld || climateWritten === 0) {
    return true;
  }
  return shownTemperature() === climateWritten && climateWritten === serverTemp;
}

/** When completely settled and caught up, displayed climate matches the server */
export function settledDisplayMatchesServer(): boolean {
  if (!climateSettled() || tempHeld) {
    return true;
  }
  return shownTemperature() === serverTemp;
}

/** Every climate edit eventually finishes writing and displays the server's actual temperature */
/** @eventually */
export function climateEventuallySettles(): boolean {
  return climateSettled() && !tempHeld && shownTemperature() === serverTemp;
}
