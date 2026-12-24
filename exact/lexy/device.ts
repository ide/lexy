// The device's own services: maps apps, addresses, links, the clipboard and haptics, and the choices that stay on it
import type { Result } from './app.contract.d.ts';
import { choice, choose, remember, withDatabase } from './database';
import { host } from './host';
import { text } from './wire';

export async function address(latitude: number, longitude: number): Promise<Result<'address'>> {
  if (latitude === 0 && longitude === 0) {
    return { line: '' };
  }
  try {
    return { line: text((await host.native({ op: 'geocode', latitude, longitude })).line) };
  } catch {
    return { line: '' };
  }
}

/** The installed maps apps, and the saved one if it is still installed. The chooser asks again once it is not. */
export async function mapsApp(): Promise<Result<'mapsApp'>> {
  // An early build kept the choice in the Keychain
  const earlier = host.keychain.get('lexy.maps');
  // Apple Maps is on every device. A probe that fails says nothing of the others, so it clears no choice.
  const found = await host.native({ op: 'installed' }).catch(() => null);
  const installed = { apple: !found || found.apple === true, google: found?.google === true, waze: found?.waze === true };
  const provider = (await choice('maps')) ?? earlier ?? '';
  const isInstalled = new Map(Object.entries(installed)).get(provider) === true;
  if (!found || provider === '' || isInstalled) {
    return { provider, ...installed };
  }
  await remember('maps', '');
  return { provider: '', ...installed };
}

export async function setMapsApp(provider: string): Promise<Result<'setMapsApp'>> {
  await choose('maps', provider);
  return mapsApp();
}

/** Opens the car's place in a maps app, by its own scheme or else its web link */
export async function openMaps(provider: string, latitude: number, longitude: number, name: string): Promise<Result<'openMaps'>> {
  for (const url of mapsLinks(provider, `${latitude},${longitude}`, encodeURIComponent(name))) {
    const reply = await host.native({ op: 'open', url }).catch(() => null);
    if (reply?.opened === true) {
      return { ok: true, error: '' };
    }
  }
  return { ok: false, error: 'The app didn’t open your vehicle’s location, possibly because it was just uninstalled. Choose another maps app in Settings, or reinstall this one from the App Store.' };
}

function mapsLinks(provider: string, place: string, name: string): string[] {
  switch (provider) {
    case 'google':
      return [`comgooglemaps://?q=${place}(${name})&center=${place}`, `https://www.google.com/maps/search/?api=1&query=${place}`];
    case 'waze':
      return [`waze://?ll=${place}&navigate=yes`, `https://waze.com/ul?ll=${place}&navigate=yes`];
    default:
      return [`maps://?ll=${place}&q=${name}`, `https://maps.apple.com/?ll=${place}&q=${name}`];
  }
}

/** Whether developer mode is on, and since when Performance shows samples. One query reads both for Settings. */
export async function developerMode(): Promise<Result<'developerMode'>> {
  const found = await withDatabase(db => db.query("SELECT key, value FROM choices WHERE key IN ('developer', 'observe-cleared')")).catch(() => null);
  const choices = new Map(found?.rows.map(([key, value]) => [key, value]));
  const device = await host.native({ op: 'device' }).then(({ model }) => text(model)).catch(() => 'iPhone');
  return { on: choices.get('developer') === 'on', clearedAt: Number(choices.get('observe-cleared')) || 0, device };
}

export async function setDeveloperMode(on: boolean): Promise<Result<'setDeveloperMode'>> {
  try {
    await choose('developer', on ? 'on' : 'off');
    return { ok: true, status: 200, error: '' };
  } catch {
    return { ok: false, status: 0, error: 'Lexy couldn’t write its settings on this device. Check available storage and try again.' };
  }
}

export async function launchLink(url: string): Promise<Result<'launchLink'>> {
  const { opened } = await host.native({ op: 'link', url });
  return opened === true ? { ok: true, error: '' } : { ok: false, error: 'The device could not open this link.' };
}

export async function copyReport(report: string): Promise<Result<'copyReport'>> {
  await host.native({ op: 'copy', text: report });
  return { ok: true, error: '' };
}

/** Plays a haptic, which nothing waits for */
export async function feel(style: string): Promise<Result<'feel'>> {
  await host.native({ op: 'haptic', style }).catch(() => undefined);
  return { ok: true, error: '' };
}
