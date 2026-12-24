import { inTurn, sources } from './data';

// The Keychain items and the folder that only early builds used stay granted for their contents to move out of
export const grants = `crypto.random
clock
net.fetch https://login.lexusdriverslogin.com
net.fetch https://onecdn.telematicsct.com
net.fetch https://lexy-50920011-production-1mhb1n.sbh.expo.app
secret.keep lexy.lexus
secret.keep lexy.demo
secret.keep lexy.demo.session
secret.keep lexy.session
secret.keep lexy.maps
fs.read app:/data/lexy
fs.write app:/data/lexy`;

export const address = inTurn(sources.address);
export const authAnswer = inTurn(sources.authAnswer);
export const authChoose = inTurn(sources.authChoose);
export const authFinish = inTurn(sources.authFinish);
export const authStart = inTurn(sources.authStart);
export const backgroundRefresh = inTurn(sources.backgroundRefresh);
export const clearObserved = inTurn(sources.clearObserved);
export const climate = inTurn(sources.climate);
export const command = inTurn(sources.command);
export const copyReport = inTurn(sources.copyReport);
export const debugGarage = inTurn(sources.debugGarage);
export const developerMode = inTurn(sources.developerMode);
export const diagnosticPreview = inTurn(sources.diagnosticPreview);
export const engine = inTurn(sources.engine);
export const feel = inTurn(sources.feel);
export const flushReports = inTurn(sources.flushReports);
export const garage = inTurn(sources.garage);
export const launchLink = inTurn(sources.launchLink);
export const logVehicleState = inTurn(sources.logVehicleState);
export const mapsApp = inTurn(sources.mapsApp);
export const observed = inTurn(sources.observed);
export const openMaps = inTurn(sources.openMaps);
export const prime = inTurn(sources.prime);
export const rename = inTurn(sources.rename);
export const savedVehicle = inTurn(sources.savedVehicle);
export const services = inTurn(sources.services);
export const session = inTurn(sources.session);
export const sessionLog = inTurn(sources.sessionLog);
export const setClimate = inTurn(sources.setClimate);
export const setDemoFailures = inTurn(sources.setDemoFailures);
export const setDeveloperMode = inTurn(sources.setDeveloperMode);
export const setMapsApp = inTurn(sources.setMapsApp);
export const signOut = inTurn(sources.signOut);
export const spec = inTurn(sources.spec);
export const status = inTurn(sources.status);
export const submitFeedback = inTurn(sources.submitFeedback);
export const tires = inTurn(sources.tires);
export const useDemo = inTurn(sources.useDemo);
// Answer the clock at once, not after the requests that are waiting for their turn
export const wallClock = sources.wallClock;
