import { sources } from './data';

// Include the loopback demo token server only in development
// Keep the legacy session and file grants until their contents migrate
export const grants = `timers
crypto.random
clock
net.fetch https://login.lexusdriverslogin.com
net.fetch https://onecdn.telematicsct.com
development net.fetch http://127.0.0.1:4310
secret.keep lexy.lexus
secret.keep lexy.demo
secret.keep lexy.demo.session
secret.keep lexy.session
secret.keep lexy.maps
sqlite.open app:/data/lexy.db
fs.read app:/data/lexy
fs.write app:/data/lexy`;

export const address = sources.address;
export const authAnswer = sources.authAnswer;
export const authChoose = sources.authChoose;
export const authFinish = sources.authFinish;
export const authStart = sources.authStart;
export const clearObserved = sources.clearObserved;
export const climate = sources.climate;
export const command = sources.command;
export const copyReport = sources.copyReport;
export const debugGarage = sources.debugGarage;
export const developerMode = sources.developerMode;
export const engine = sources.engine;
export const feel = sources.feel;
export const foregroundGrace = sources.foregroundGrace;
export const garage = sources.garage;
export const launchLink = sources.launchLink;
export const logVehicleState = sources.logVehicleState;
export const mapsApp = sources.mapsApp;
export const observed = sources.observed;
export const openMaps = sources.openMaps;
export const pause = sources.pause;
export const prime = sources.prime;
export const rename = sources.rename;
export const services = sources.services;
export const session = sources.session;
export const sessionLog = sources.sessionLog;
export const setClimate = sources.setClimate;
export const setDemoFailures = sources.setDemoFailures;
export const setDemoTokens = sources.setDemoTokens;
export const setDeveloperMode = sources.setDeveloperMode;
export const setMapsApp = sources.setMapsApp;
export const signOut = sources.signOut;
export const spec = sources.spec;
export const status = sources.status;
export const tires = sources.tires;
export const useDemo = sources.useDemo;
