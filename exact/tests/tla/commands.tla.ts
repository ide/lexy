// Models app.contract's remote lock confirmation, reversal baselines, VIN switching, poll wake budget, and throwing
// source recovery (`on failed(e)`).

type Vin = 'A' | 'B';
type LockState = 'locked' | 'unlocked';
type LockIntent = '' | 'locked' | 'unlocked';

// Scaled down from 5/10 to 2/4 to keep exhaustive BFS under one second while exercising before-wake, wake, after-wake,
// and timeout polls.
const WAKE_POLL = 2;
const MAX_POLLS = 4;
const MAX_CLOCK = 3;

let carVin: Vin = 'A';
let commandVin: '' | Vin = '';
let submitting: LockIntent = '';
let lockTarget: LockIntent = '';
let lockAcceptedAt = 0;
let lockBaseline = 0;
let lockPolls = 0;
let lockWakeCount = 0;

let doorLock: LockState = 'locked';
let statusOccurred = 1;
let statusFetched = 1;
let clock = 1;

function sameVehicle(): boolean {
  return commandVin !== '' && commandVin === carVin;
}

function lockSettled(): boolean {
  return (
    sameVehicle()
    && statusFetched >= lockAcceptedAt
    && lockTarget !== ''
    && lockTarget === doorLock
    && (lockBaseline === 0 || statusOccurred > lockBaseline)
  );
}

/** User submits a lock or unlock command when no command is submitting */
export function submitLockCommand(target: LockState): void {
  if (submitting !== '' || clock >= MAX_CLOCK) {
    return;
  }
  if (lockTarget === target && sameVehicle() && !lockSettled()) {
    return;
  }
  submitting = target;
  commandVin = carVin;
}

/** Lexus accepts the command (`returnCode == "000000"`) */
/** @fair */
export function acceptLockCommand(): void {
  if (submitting === '') {
    return;
  }
  const target = submitting;
  submitting = '';
  if (!sameVehicle()) {
    return;
  }
  clock = clock + 1;
  lockAcceptedAt = clock;
  lockBaseline = lockTarget !== '' || doorLock === target ? statusOccurred : 0;
  lockTarget = target;
  lockPolls = 0;
  lockWakeCount = 0;
}

/** Lexus refuses the command or the native source throws (`on failed(e)`) */
/** @fair */
export function failLockCommand(): void {
  if (submitting === '') {
    return;
  }
  // Preserve any earlier active lockTarget, baseline and polls
  submitting = '';
}

/** A vehicle status report lands (may be stale, out-of-order, or fresh) */
export function receiveStatus(nextLock: LockState, occurred: 1 | 2 | 3, fetched: 1 | 2 | 3): void {
  if (fetched > clock || (nextLock === doorLock && occurred === statusOccurred && fetched === statusFetched)) {
    return;
  }
  doorLock = nextLock;
  statusOccurred = occurred;
  statusFetched = fetched;
}

/** `lockConfirmed` task finishes the pending lock once settled */
/** @fair */
export function confirmLock(): void {
  if (submitting !== '' || lockTarget === '' || !lockSettled()) {
    return;
  }
  lockTarget = '';
}

/** Poll tick while lock is pending: wakes car once at WAKE_POLL, gives up at MAX_POLLS */
/** @fair */
export function pollLockTick(): void {
  if (submitting !== '' || lockTarget === '' || !sameVehicle() || lockSettled()) {
    return;
  }
  if (lockPolls >= MAX_POLLS) {
    lockTarget = '';
    return;
  }
  if (lockPolls === WAKE_POLL) {
    lockWakeCount = lockWakeCount + 1;
  }
  lockPolls = lockPolls + 1;
}

/** Account switches to another vehicle (`vehicleChanged` clears all command state) */
export function switchVehicle(nextVin: Vin): void {
  if (nextVin === carVin) {
    return;
  }
  carVin = nextVin;
  submitting = '';
  commandVin = '';
  lockTarget = '';
  lockBaseline = 0;
  lockPolls = 0;
  lockWakeCount = 0;
}

/** Active commands always belong to the current vehicle */
export function noCrossVehicleCommand(): boolean {
  return (submitting === '' && lockTarget === '') || commandVin === carVin;
}

/**
 * Every non-timeout, same-vehicle confirmation must be backed by a status report for that VIN asked at or after
 * acceptance and strictly newer than `lockBaseline` when a baseline was required.
 */
/** @always */
export function confirmationRequiresFreshReport(prev: {
  carVin: Vin;
  commandVin: '' | Vin;
  lockTarget: LockIntent;
  lockAcceptedAt: number;
  lockBaseline: number;
  lockPolls: number;
  doorLock: LockState;
  statusOccurred: number;
  statusFetched: number;
}): boolean {
  if (prev.lockTarget !== '' && lockTarget === '' && prev.carVin === carVin && prev.lockPolls < MAX_POLLS) {
    return (
      prev.commandVin === prev.carVin
      && prev.doorLock === prev.lockTarget
      && prev.statusFetched >= prev.lockAcceptedAt
      && (prev.lockBaseline === 0 || prev.statusOccurred > prev.lockBaseline)
    );
  }
  return true;
}

/** Reversing an active command or re-issuing the current door state sets `lockBaseline` to the last report time */
/** @always */
export function reversalSetsBaseline(prev: {
  submitting: LockIntent;
  lockTarget: LockIntent;
  doorLock: LockState;
  statusOccurred: number;
  clock: number;
}): boolean {
  if (prev.submitting !== '' && submitting === '' && clock > prev.clock) {
    if (prev.lockTarget !== '' || prev.doorLock === prev.submitting) {
      return lockBaseline === prev.statusOccurred;
    }
  }
  return true;
}

/** Lock confirmation wakes the car at most once per command */
export function lockWakeAtMostOnce(): boolean {
  return lockWakeCount <= 1;
}

/** Lock polls never exceed the poll bound */
export function lockPollsBounded(): boolean {
  return lockPolls <= MAX_POLLS;
}

/** A rejected or throwing command never clears an earlier active command's target or baseline */
/** @always */
export function failurePreservesEarlierCommand(prev: {
  submitting: LockIntent;
  lockTarget: LockIntent;
  lockBaseline: number;
  lockPolls: number;
  carVin: Vin;
  clock: number;
}): boolean {
  if (prev.carVin !== carVin) {
    return true;
  }
  if (prev.submitting !== '' && submitting === '' && clock === prev.clock) {
    return lockTarget === prev.lockTarget && lockBaseline === prev.lockBaseline && lockPolls === prev.lockPolls;
  }
  return true;
}

/** Every pending lock command eventually confirms, times out, fails, or clears on a VIN change */
/** @eventually */
export function commandsEventuallySettle(): boolean {
  return submitting === '' && lockTarget === '';
}
