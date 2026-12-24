// Models TurnGate.swift, Renewal.swift and oauth/index.ts: serialized turns, cancellation while a read or native renewal
// is in flight, single-use refresh tokens on Lexus, sign-out isolation, and gateway refusal cooldown.

type SourceId = 'A' | 'B';
type SourcePhase =
  | 'idle'
  | 'waiting'
  | 'hasTurn'
  | 'readingHttp'
  | 'renewSending'
  | 'renewStored'
  | 'signingOut'
  | 'done';

const MAX_ROTATIONS = 2;

// TurnGate state
let holder: SourceId | 'none' = 'none';
let isDropped = false;
let activeWrites = 0;
let queue: SourceId[] = [];

// Source states (two concurrent sources competing for turns)
let phaseA: SourcePhase = 'idle';
let phaseB: SourcePhase = 'idle';
let tokenSentA = 0;
let tokenSentB = 0;

// Lexus server state: single-use refresh tokens (version increments on every rotation)
let serverRefresh = 1;
let accessExpired = true;

// Keychain state: 0 means signed out
let keychainRefresh = 1;
let keychainAccess = 1;
let signedOutByInvalidGrant = false;
let signedOutExplicitly = false;

// Gateway refusal cooldown (oauth/index.ts `mayRenew`)
let refusedAccess = 0;
let refusedAt = 0;
let clock = 1;
let renewalsStarted = 0;

function phaseOf(id: SourceId): SourcePhase {
  return id === 'A' ? phaseA : phaseB;
}

function setPhase(id: SourceId, phase: SourcePhase): void {
  if (id === 'A') {
    phaseA = phase;
  } else {
    phaseB = phase;
  }
}

function setTokenSent(id: SourceId, token: number): void {
  if (id === 'A') {
    tokenSentA = token;
  } else {
    tokenSentB = token;
  }
}

function tokenSentOf(id: SourceId): number {
  return id === 'A' ? tokenSentA : tokenSentB;
}

function releaseTurn(): void {
  holder = 'none';
  isDropped = false;
  activeWrites = 0;
  if (queue.length > 0) {
    const next = queue[0];
    queue = queue.slice(1);
    holder = next;
    setPhase(next, 'hasTurn');
  }
}

function dropHolder(): void {
  isDropped = true;
  if (activeWrites === 0) {
    releaseTurn();
  }
}

export function startSource(id: SourceId): void {
  if (phaseOf(id) !== 'idle' || signedOutExplicitly || signedOutByInvalidGrant) {
    return;
  }
  if (holder === 'none') {
    holder = id;
    setPhase(id, 'hasTurn');
  } else {
    queue = [...queue, id];
    setPhase(id, 'waiting');
  }
}

/** Exact cancels a waiting source before it ever gets a turn */
export function cancelWaiter(id: SourceId): void {
  if (phaseOf(id) !== 'waiting') {
    return;
  }
  queue = queue.filter(other => other !== id);
  setPhase(id, 'idle');
}

/** The active source begins a vehicle HTTP read (`keepsTurn = false`) */
/** @fair */
export function beginHttpRead(id: SourceId): void {
  if (holder !== id || phaseOf(id) !== 'hasTurn') {
    return;
  }
  setPhase(id, 'readingHttp');
}

/** Gateway answers 403 on an expired token; source invokes native `lexy.renew` (`keepsTurn = true`) unless in cooldown */
/** @fair */
export function startNativeRenewal(id: SourceId): void {
  if (holder !== id || phaseOf(id) !== 'readingHttp') {
    return;
  }
  if (keychainRefresh === 0 || !accessExpired || serverRefresh > MAX_ROTATIONS) {
    setPhase(id, 'done');
    releaseTurn();
    return;
  }
  // `mayRenew`: skip renewing a freshly refused access token until the cooldown expires
  if (refusedAccess === keychainAccess && clock <= refusedAt) {
    setPhase(id, 'done');
    releaseTurn();
    return;
  }
  activeWrites = activeWrites + 1;
  renewalsStarted = renewalsStarted + 1;
  setTokenSent(id, keychainRefresh);
  setPhase(id, 'renewSending');
}

/** Exact drops/cancels the current source while its HTTP read or native renewal is in flight */
export function cancelHolder(id: SourceId): void {
  if (holder !== id || isDropped) {
    return;
  }
  if (phaseOf(id) !== 'readingHttp' && phaseOf(id) !== 'renewSending') {
    return;
  }
  if (phaseOf(id) === 'readingHttp') {
    // HTTP read does not hold the turn; release immediately so the next source runs
    setPhase(id, 'idle');
    dropHolder();
  } else {
    // `lexy.renew` sets `keepsTurn = true`: keep the turn until `Renewal.swift` stores the rotated token
    dropHolder();
  }
}

/**
 * Lexus spends the refresh token and `Renewal.swift` persists the rotated refresh token before answering.
 * Notice the guard does not require `holder === id`: once native `URLSession` sends the renewal, it finishes whether or
 * not `TurnGate` kept the turn, so dropping `keepsTurn` exposes the real race.
 */
/** @fair */
export function finishNativeRenewal(id: SourceId): void {
  if (phaseOf(id) !== 'renewSending') {
    return;
  }
  const sent = tokenSentOf(id);
  if (sent !== serverRefresh) {
    // Lexus rejects an already-spent refresh token with `invalid_grant`
    signedOutByInvalidGrant = true;
    keychainRefresh = 0;
    keychainAccess = 0;
  } else {
    serverRefresh = serverRefresh + 1;
    // Renewal.swift writes the rotated refresh token into the existing Keychain session before answering
    if (keychainRefresh !== 0) {
      keychainRefresh = serverRefresh;
    }
  }
  if (activeWrites > 0) {
    activeWrites = activeWrites - 1;
  }
  if (holder !== id || isDropped) {
    // Dropped script never sees the reply; release the turn if this source still owns it
    setPhase(id, 'idle');
    if (holder === id && activeWrites === 0) {
      releaseTurn();
    }
  } else {
    setPhase(id, 'renewStored');
  }
}

/** Non-dropped source receives the renewal reply, stores the new access token, and finishes its turn */
/** @fair */
export function finishScriptAfterRenewal(id: SourceId, gatewayStillRefuses: boolean): void {
  if (holder !== id || phaseOf(id) !== 'renewStored') {
    return;
  }
  if (keychainRefresh !== 0) {
    keychainAccess = serverRefresh;
    if (gatewayStillRefuses) {
      refusedAccess = keychainAccess;
      refusedAt = clock;
      accessExpired = true;
    } else {
      accessExpired = false;
    }
  }
  setPhase(id, 'done');
  releaseTurn();
}

/** Explicit sign-out takes a turn (`keepsTurn = true` on `secret.forget`), clears Keychain, and ends the session */
export function signOut(id: SourceId): void {
  if (holder !== id || phaseOf(id) !== 'hasTurn') {
    return;
  }
  signedOutExplicitly = true;
  keychainRefresh = 0;
  keychainAccess = 0;
  setPhase(id, 'signingOut');
  releaseTurn();
}

export function advanceClock(): void {
  if (clock < 2) {
    clock = clock + 1;
  }
}

/** At most one source holds the turn at any time */
export function atMostOneHolder(): boolean {
  const activeA = holder === 'A' ? 1 : 0;
  const activeB = holder === 'B' ? 1 : 0;
  return activeA + activeB <= 1;
}

/** Two sources never execute `lexy.renew` concurrently */
export function noConcurrentRenewals(): boolean {
  return !(phaseA === 'renewSending' && phaseB === 'renewSending');
}

/** Whenever no renewal is in flight and the user is signed in, Keychain holds Lexus's current unspent refresh token */
export function noLostRotation(): boolean {
  if (signedOutExplicitly || signedOutByInvalidGrant) {
    return true;
  }
  if (phaseA === 'renewSending' || phaseB === 'renewSending') {
    return true;
  }
  return keychainRefresh === serverRefresh;
}

/** Canceling a read mid-renewal never causes Lexus to reject a subsequent read with `invalid_grant` */
export function noSpuriousSignOut(): boolean {
  return !signedOutByInvalidGrant;
}

/** Once the user signs out explicitly, no dropped source ever restores a session in the Keychain */
export function noResurrectionAfterSignOut(): boolean {
  return !signedOutExplicitly || (keychainRefresh === 0 && keychainAccess === 0);
}

/** Gateway refusal cooldown prevents a refused access token from triggering another renewal before the clock advances */
/** @always */
export function cooldownPreventsRenewalStorm(prev: {
  refusedAccess: number;
  refusedAt: number;
  keychainAccess: number;
  clock: number;
  renewalsStarted: number;
}): boolean {
  if (prev.refusedAccess !== 0 && prev.refusedAccess === prev.keychainAccess && prev.clock <= prev.refusedAt) {
    return renewalsStarted === prev.renewalsStarted;
  }
  return true;
}

/** Every waiter or active renewal eventually drains so TurnGate never wedges */
/** @eventually */
export function turnsEventuallyDrain(): boolean {
  return holder === 'none' && queue.length === 0;
}
