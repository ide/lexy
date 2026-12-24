// The sources that Contract asks for data, each run as the app's one call at a time
import type { Sources } from './app.contract.d.ts';
import { car as demoCar, server as demoServer } from './demo';
import { address, copyReport, developerMode, feel, launchLink, mapsApp, openMaps, setDeveloperMode, setMapsApp } from './device';
import { host } from './host';
import { account } from './lexus';
import { clearObserved, observed } from './performance';
import { savedVehicle } from './readings';
import { diagnosticPreview, flushReports, submitFeedback } from './reports';
import { logVehicleState, sessionLog } from './session-log';
import { answerStep, finishSignIn, session, signOut, startSignIn, useDemo } from './sign-in';
import { turn } from './turn';
import { backgroundRefresh, climate, command, debugGarage, engine, garage, prime, rename, services, setClimate, spec, status, tires } from './vehicle';

// Contract asks again when an argument changes, so some arguments only key a resource: a VIN for the car that comes with
// it, and a count that goes up to read again
export const sources: Sources = {
  address,
  authAnswer: answerStep,
  authChoose: (attempt, preview, raw, index) => answerStep(attempt, preview, raw, 'ChoiceCallback', index),
  authFinish: finishSignIn,
  authStart: startSignIn,
  backgroundRefresh,
  clearObserved,
  climate: (_vin, car, _count, at) => climate(car, at),
  command,
  copyReport,
  debugGarage,
  developerMode,
  diagnosticPreview,
  engine: (_vin, car, _count, at) => engine(car, at),
  feel,
  flushReports,
  garage: (_signedIn, _count, at) => garage(at),
  launchLink,
  logVehicleState,
  mapsApp,
  observed,
  openMaps,
  prime,
  rename,
  savedVehicle: () => savedVehicle(account()),
  services: (_vin, car, at) => services(car, at),
  session,
  sessionLog,
  setClimate,
  setDemoFailures: on => {
    demoServer.failing = on;
    return { ok: true, status: 200, error: '' };
  },
  setDeveloperMode,
  setMapsApp,
  signOut,
  spec: (_vin, car, at) => spec(car, at),
  status: (_vin, car, _count, at) => status(car, at),
  submitFeedback,
  tires: (_vin, car, _count, at) => tires(car, at),
  useDemo,
  wallClock: () => Date.now(),
};

/** Runs a source as a turn, with what the last one kept (turn.ts) and the demo's car as it left them */
export function inTurn<Arguments extends unknown[], Answer>(source: (...args: Arguments) => Answer | Promise<Answer>): (...args: Arguments) => Promise<Answer> {
  return async (...args) => {
    const memory = await host.begin();
    if (memory) {
      const kept = JSON.parse(memory);
      Object.assign(demoCar, kept.demoCar);
      Object.assign(demoServer, kept.demoServer);
      delete kept.demoCar;
      delete kept.demoServer;
      Object.assign(turn, kept);
    }
    try {
      return await source(...args);
    } finally {
      await host.end(JSON.stringify({ ...turn, demoCar, demoServer }));
    }
  };
}
