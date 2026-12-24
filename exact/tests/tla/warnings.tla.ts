// Models app.contract's warning banner quiescence, 1 s foreground offline grace, tab persistence, 401 priority,
// earlier-launch failure suppression, and immediate recovery clearing.

type Tab = 'status' | 'specs' | 'settings';
type Visibility = 'visible' | 'hidden';
// `earlier-*` models a persisted failure whose `fetchedMs < launchEpoch` (from an earlier launch)
type ReadOutcome = 'ok' | 'earlier-error' | 'earlier-401' | 'error' | '401';
type WarningKind = '' | 'offline' | 'session-error' | 'garage-error' | 'status-error';

let tab: Tab = 'status';
let visibility: Visibility = 'visible';
let connected = true;
let offlineReady = true;

let garageOutcome: ReadOutcome = 'ok';
let statusOutcome: ReadOutcome = 'ok';

let statusWarningConfirmed: WarningKind = '';
let specsWarningConfirmed: WarningKind = '';

function garageFailed(): boolean {
  return garageOutcome === 'error' || garageOutcome === '401';
}

function statusFailed(): boolean {
  return statusOutcome === 'error' || statusOutcome === '401';
}

function rawStatusWarning(): WarningKind {
  if (!connected) {
    return 'offline';
  }
  if (garageOutcome === '401' || statusOutcome === '401') {
    return 'session-error';
  }
  if (garageOutcome === 'error') {
    return 'garage-error';
  }
  if (statusOutcome === 'error') {
    return 'status-error';
  }
  return '';
}

function rawSpecsWarning(): WarningKind {
  if (!connected) {
    return 'offline';
  }
  if (garageOutcome === '401') {
    return 'session-error';
  }
  if (garageOutcome === 'error') {
    return 'garage-error';
  }
  return '';
}

function isReadFailure(kind: WarningKind): boolean {
  return kind === 'session-error' || kind === 'garage-error' || kind === 'status-error';
}

function settled(raw: WarningKind, confirmed: WarningKind): WarningKind {
  if (raw === 'offline') {
    return offlineReady ? 'offline' : '';
  }
  if (isReadFailure(raw)) {
    return confirmed === raw ? raw : '';
  }
  return '';
}

function pruneConfirmations(): void {
  if (rawStatusWarning() !== statusWarningConfirmed) {
    statusWarningConfirmed = '';
  }
  if (rawSpecsWarning() !== specsWarningConfirmed) {
    specsWarningConfirmed = '';
  }
}

export function switchTab(next: Tab): void {
  if (next === tab) {
    return;
  }
  tab = next;
}

export function setVisibility(next: Visibility): void {
  if (next === visibility) {
    return;
  }
  visibility = next;
  offlineReady = false;
}

export function allowOffline(): void {
  if (visibility !== 'visible' || offlineReady) {
    return;
  }
  offlineReady = true;
}

export function setConnected(online: boolean): void {
  if (online === connected) {
    return;
  }
  connected = online;
  if (!online) {
    statusWarningConfirmed = '';
    specsWarningConfirmed = '';
  } else {
    pruneConfirmations();
  }
}

export function updateGarage(outcome: ReadOutcome): void {
  if (outcome === garageOutcome) {
    return;
  }
  garageOutcome = outcome;
  pruneConfirmations();
}

export function updateStatus(outcome: ReadOutcome): void {
  if (outcome === statusOutcome) {
    return;
  }
  statusOutcome = outcome;
  pruneConfirmations();
}

export function confirmWarnings(): void {
  if (visibility !== 'visible') {
    return;
  }
  const s = rawStatusWarning();
  if (isReadFailure(s)) {
    statusWarningConfirmed = s;
  }
  const p = rawSpecsWarning();
  if (isReadFailure(p)) {
    specsWarningConfirmed = p;
  }
}

/** Returning to foreground arms the 1 s offline grace window */
/** @always */
export function foregroundReturnArmsGrace(prev: { visibility: Visibility }): boolean {
  if (prev.visibility === 'hidden' && visibility === 'visible') {
    return !offlineReady;
  }
  return true;
}

/** Neither screen flashes an offline banner during the foreground grace window */
export function noOfflineFlashDuringGrace(): boolean {
  if (offlineReady) {
    return true;
  }
  return settled(rawStatusWarning(), statusWarningConfirmed) !== 'offline'
    && settled(rawSpecsWarning(), specsWarningConfirmed) !== 'offline';
}

/** Switching tabs never resets foreground grace or drops a confirmed warning on either screen */
/** @always */
export function tabSwitchPreservesGraceAndConfirmations(prev: {
  tab: Tab;
  visibility: Visibility;
  connected: boolean;
  offlineReady: boolean;
  statusWarningConfirmed: WarningKind;
  specsWarningConfirmed: WarningKind;
  garageOutcome: ReadOutcome;
  statusOutcome: ReadOutcome;
}): boolean {
  if (
    prev.tab !== tab
    && prev.visibility === visibility
    && prev.connected === connected
    && prev.garageOutcome === garageOutcome
    && prev.statusOutcome === statusOutcome
  ) {
    return offlineReady === prev.offlineReady
      && statusWarningConfirmed === prev.statusWarningConfirmed
      && specsWarningConfirmed === prev.specsWarningConfirmed;
  }
  return true;
}

/** A 401 session refusal outranks every other read error when online */
export function sessionRefusalOutranksOtherErrors(): boolean {
  if (!connected) {
    return true;
  }
  if (garageOutcome === '401' || statusOutcome === '401') {
    return rawStatusWarning() === 'session-error';
  }
  return true;
}

/** Failures kept from an earlier launch raise no warning banner */
export function earlierLaunchFailuresSilent(): boolean {
  if (!connected) {
    return true;
  }
  if (!garageFailed() && !statusFailed()) {
    return rawStatusWarning() === '' && rawSpecsWarning() === '';
  }
  return true;
}

/** Recovery clears both banners immediately */
export function recoveryClearsImmediately(): boolean {
  if (connected && !garageFailed() && !statusFailed()) {
    return settled(rawStatusWarning(), statusWarningConfirmed) === ''
      && settled(rawSpecsWarning(), specsWarningConfirmed) === '';
  }
  return true;
}
