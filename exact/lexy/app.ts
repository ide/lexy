import { sessionSource, sources } from './data';

// Include the loopback demo token server only in development
// Keep the legacy session and file grants until their contents migrate
export const grants = `crypto.random
clock
net.fetch https://login.lexusdriverslogin.com
net.fetch https://onecdn.telematicsct.com
net.fetch https://lexy-50920011-production-1mhb1n.sbh.expo.app
development net.fetch http://127.0.0.1:4310
secret.keep lexy.lexus
secret.keep lexy.demo
secret.keep lexy.demo.session
secret.keep lexy.session
secret.keep lexy.maps
fs.read app:/data/lexy
fs.write app:/data/lexy`;

export const address = sessionSource(sources.address);
export const authAnswer = sessionSource(sources.authAnswer);
export const authChoose = sessionSource(sources.authChoose);
export const authFinish = sessionSource(sources.authFinish);
export const authStart = sessionSource(sources.authStart);
export const backgroundRefresh = sessionSource(sources.backgroundRefresh);
export const clearObserved = sessionSource(sources.clearObserved);
export const climate = sessionSource(sources.climate);
export const command = sessionSource(sources.command);
export const copyReport = sessionSource(sources.copyReport);
export const debugGarage = sessionSource(sources.debugGarage);
export const developerMode = sessionSource(sources.developerMode);
export const diagnosticPreview = sessionSource(sources.diagnosticPreview);
export const engine = sessionSource(sources.engine);
export const feel = sessionSource(sources.feel);
export const flushReports = sessionSource(sources.flushReports);
export const garage = sessionSource(sources.garage);
export const launchLink = sessionSource(sources.launchLink);
export const logVehicleState = sessionSource(sources.logVehicleState);
export const mapsApp = sessionSource(sources.mapsApp);
export const observed = sessionSource(sources.observed);
export const openMaps = sessionSource(sources.openMaps);
export const prime = sessionSource(sources.prime);
export const rename = sessionSource(sources.rename);
export const savedVehicle = sessionSource(sources.savedVehicle);
export const services = sessionSource(sources.services);
export const session = sessionSource(sources.session);
export const sessionLog = sessionSource(sources.sessionLog);
export const setClimate = sessionSource(sources.setClimate);
export const setDemoFailures = sessionSource(sources.setDemoFailures);
export const setDemoTokens = sessionSource(sources.setDemoTokens);
export const setDeveloperMode = sessionSource(sources.setDeveloperMode);
export const setMapsApp = sessionSource(sources.setMapsApp);
export const signOut = sessionSource(sources.signOut);
export const spec = sessionSource(sources.spec);
export const status = sessionSource(sources.status);
export const submitFeedback = sessionSource(sources.submitFeedback);
export const tires = sessionSource(sources.tires);
export const useDemo = sessionSource(sources.useDemo);
// Read the host wall clock without taking TurnGate so foreground wake sync never queues behind HTTP
export const wallClock = (): number => Date.now();
