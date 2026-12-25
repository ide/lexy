import process from 'node:process';
import { test as mobileTest, type Device } from '@e2e-dev/mobile';
import { expect, type App, type Locator, type Screen } from 'e2e';
import { shouldInstallApp } from './config.ts';

export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export const test = mobileTest.extend<{}, { readonly installedApp: void }>({
  installedApp: [
    async ({ device }, use): Promise<void> => {
      if (shouldInstallApp(process.env)) {
        await device.installApp(undefined, { reinstall: true });
      }
      await use(undefined);
    },
    { scope: 'worker', auto: true },
  ],
});

export const { describe, beforeAll, afterAll, beforeEach, afterEach } = test;
export { expect };
export type { App, Device, Locator, Screen };

export function isDuoDevice(device: Device): boolean {
  return /duo/i.test(device.unstable_raw.deviceName);
}

/** Resets Keychain and app data, unlocks Developer Mode via lexy://developer, and signs in to the demo vehicle */
export async function signInToDemo(app: App, device: Device, screen: Screen): Promise<void> {
  await device.clearKeychain();
  await app.clearState();
  await expect(screen.getByTestId('sign-in')).toBeVisible();
  await device.openLink('lexy://developer');
  const tryDemo = screen.getByTestId('try-demo');
  const openLinkPrompt = screen.getByRole('alert').getByRole('button', 'Open');
  await tryDemo.or(openLinkPrompt).waitFor({ state: 'visible' });
  if (await openLinkPrompt.isVisible()) {
    await device.alert('accept');
  }
  await expect(tryDemo).toBeVisible();
  await tryDemo.tap();
  await expect(screen.getByTestId('status-body')).toBeVisible();
  await expect(screen.getByTestId('fuel-value')).toBeVisible();
}

/** Waits for the active window to settle on the lit display and satisfy `predicate`, tolerating transient fold panel-switch frames */
export async function waitForViewport(
  device: Device,
  predicate: (viewport: Viewport) => boolean,
  description: string = 'expected viewport',
  timeout: number = 20_000,
): Promise<Viewport> {
  let latest: Viewport = { width: 0, height: 0 };
  await expect
    .poll(
      async (): Promise<string> => {
        latest = await device.viewport();
        return predicate(latest) ? description : `${latest.width}x${latest.height}`;
      },
      { timeout },
    )
    .toBe(description);
  return latest;
}

/** Scrolls `container` until `target` is visible and its tap center sits clear of the top navigation bar and bottom tab bar */
export async function scrollIntoTappableArea(
  device: Device,
  container: Locator,
  target: Locator,
): Promise<void> {
  const viewport = await waitForViewport(device, size => size.width > 0 && size.height > 0);
  const topClearance = 100;
  const bottomClearance = viewport.height - 110;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await target.isVisible()) {
      const box = await target.boundingBox();
      if (box !== null) {
        const centerY = box.y + box.height / 2;
        if (centerY >= topClearance && centerY <= bottomClearance) {
          return;
        }
        await container.swipe({ direction: centerY > bottomClearance ? 'down' : 'up', momentum: 'slow' });
        continue;
      }
    }
    await container.swipe({ direction: 'down', momentum: 'slow' });
  }
  await expect(target).toBeVisible();
}

/** Verifies a locator is visible and its frame lies inside the active viewport within 1 pt rounding tolerance */
export async function expectInsideViewport(locator: Locator, viewport: Viewport): Promise<Bounds> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  const bounds = box!;
  expect(bounds.width).toBeGreaterThan(0);
  expect(bounds.height).toBeGreaterThan(0);
  expect(bounds.x).toBeGreaterThanOrEqual(-1);
  expect(bounds.y).toBeGreaterThanOrEqual(-1);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height + 1);
  return bounds;
}
