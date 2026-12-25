import {
  describe,
  expect,
  expectInsideViewport,
  isDuoDevice,
  scrollIntoTappableArea,
  signInToDemo,
  test,
  waitForViewport,
  type App,
  type Device,
  type Screen,
} from './fixtures.ts';

describe('Lexy simulator journeys', () => {
  test('verifies cold deep link, rotations and Duo postures, unlock alert, MapKit sheet, keyboard rename, restart persistence, and sign-out', async ({
    app,
    device,
    screen,
  }): Promise<void> => {
    await signInToDemo(app, device, screen);
    await verifyRotationsAndDuoPostures(device, screen);
    await verifyUnlockAlertAndMapSheet(screen);
    await verifyKeyboardRenameAndRestartPersistence(app, device, screen);
    await verifySignOutAlert(device, screen);
  });
});

async function verifyUnlockAlertAndMapSheet(screen: Screen): Promise<void> {
  await expect(screen.getByTestId('lock-label')).toHaveText('Locked');

  // Verify native UIAlertController confirmation cancels cleanly without changing lock state
  await screen.getByTestId('command-door-unlock').tap();
  const cancelButton = screen.getByRole('button', 'Cancel');
  await expect(cancelButton).toBeVisible();
  await cancelButton.tap();
  await expect(screen.getByTestId('lock-label')).toHaveText('Locked');

  // Confirm unlock and wait for the demo server's live telemetry poll to settle Unlocked
  await screen.getByTestId('command-door-unlock').tap();
  const confirmUnlock = screen.getByRole('button', 'Unlock').last();
  await expect(confirmUnlock).toBeVisible();
  await confirmUnlock.tap();
  await expect(screen.getByTestId('lock-label')).toHaveText('Unlocked', { timeout: 15_000 });

  // Open and close the native UISheetPresentationController containing MapKit
  await screen.getByTestId('last-parked').tap();
  await expect(screen.getByTestId('map-sheet')).toBeVisible();
  await expect(screen.getByTestId('map')).toBeVisible();
  await screen.getByTestId('close-map').tap();
  await expect(screen.getByTestId('map-sheet')).toBeHidden();
}

async function verifyRotationsAndDuoPostures(device: Device, screen: Screen): Promise<void> {
  try {
    // Unfold before setting orientation because opening the Duo switches display panels
    if (isDuoDevice(device)) {
      await device.fold('open');
      await waitForViewport(device, size => Math.min(size.width, size.height) > 500, 'open inner display');
    }
    await device.setOrientation('portrait');

    const portrait = await waitForViewport(
      device,
      size => size.height > size.width && (!isDuoDevice(device) || size.width > 500),
      'unfolded portrait',
    );
    const portraitHero = await expectInsideViewport(screen.getByTestId('hero'), portrait);
    expect(portraitHero.width).toBeGreaterThan(portrait.width - 60);
    await expectInsideViewport(screen.getByTestId('controls'), portrait);

    // Rotate unfolded portrait -> landscape-left and check both Status and Specs across UITabBarController
    await device.setOrientation('landscape-left');
    const landscape = await waitForViewport(device, size => size.width > size.height, 'unfolded landscape');
    await expectInsideViewport(screen.getByTestId('hero'), landscape);
    await expectInsideViewport(screen.getByTestId('controls'), landscape);

    await screen.getByTestId('tab-specs').tap();
    await expectInsideViewport(screen.getByTestId('specs-body'), landscape);
    await screen.getByTestId('tab-status').tap();
    await expect(screen.getByTestId('status-body')).toBeVisible();

    // Rotate back to portrait and verify full-width hero returns with no trailing gap
    await device.setOrientation('portrait');
    const returnedPortrait = await waitForViewport(device, size => size.height > size.width, 'returned portrait');
    const returnedHero = await expectInsideViewport(screen.getByTestId('hero'), returnedPortrait);
    expect(Math.abs(returnedHero.width - portraitHero.width)).toBeLessThanOrEqual(2);

    if (!isDuoDevice(device)) {
      return;
    }

    // Fold to half-open (book mode) on the inner display
    await device.fold('half-open');
    const bookViewport = await waitForViewport(
      device,
      size => Math.min(size.width, size.height) > 500,
      'half-open book display',
    );
    await expectInsideViewport(screen.getByTestId('hero'), bookViewport);
    await expectInsideViewport(screen.getByTestId('controls'), bookViewport);

    // Fold closed to the narrower outer cover display, then rotate landscape on the cover display
    await device.fold('closed');
    await waitForViewport(device, size => Math.min(size.width, size.height) < portrait.width, 'closed cover display');
    await device.setOrientation('portrait');
    const closedPortrait = await waitForViewport(
      device,
      size => size.width > 0 && size.width < portrait.width && size.height > size.width,
      'closed portrait',
    );
    await expectInsideViewport(screen.getByTestId('hero'), closedPortrait);

    await device.setOrientation('landscape-left');
    const closedLandscape = await waitForViewport(device, size => size.width > size.height, 'closed landscape');
    await expectInsideViewport(screen.getByTestId('hero'), closedLandscape);
  } finally {
    if (isDuoDevice(device)) {
      await device.fold('open');
      await waitForViewport(device, size => Math.min(size.width, size.height) > 500, 'restored open display');
    }
    await device.setOrientation('portrait');
    await waitForViewport(device, size => size.height > size.width, 'restored portrait');
  }
}

async function verifyKeyboardRenameAndRestartPersistence(app: App, device: Device, screen: Screen): Promise<void> {
  await screen.getByTestId('tab-settings').tap();
  const settingsList = screen.getByTestId('settings-scroll');
  await expect(settingsList).toBeVisible();

  // Open Vehicle Name from the native UICollectionView, edit via software keyboard, and save
  const editNameRow = screen.getByTestId('edit-name');
  await scrollIntoTappableArea(device, settingsList, editNameRow);
  await editNameRow.tap();
  await expect(screen.getByTestId('rename')).toBeVisible();
  await screen.getByTestId('clear-name').tap();
  await screen.getByTestId('name-input').fill('Road Trip');
  await screen.getByTestId('save-name').tap();

  await expect(settingsList).toBeVisible();
  await scrollIntoTappableArea(device, settingsList, editNameRow);
  await expect(screen.getByText('Road Trip')).toBeVisible();

  // Relaunch and confirm Keychain and SQLite restore the signed-in dashboard. The in-memory demo server resets its vehicle state on process restart, so assert session restoration rather than mutable demo fields.
  await app.restart();
  await expect(screen.getByTestId('status-body')).toBeVisible();
  await expect(screen.getByTestId('sign-in')).toBeHidden();
  await expect(screen.getByTestId('fuel-value')).toBeVisible();
}

async function verifySignOutAlert(device: Device, screen: Screen): Promise<void> {
  await screen.getByTestId('tab-settings').tap();
  const settingsList = screen.getByTestId('settings-scroll');
  await expect(settingsList).toBeVisible();
  const signOutRow = screen.getByTestId('sign-out');
  await scrollIntoTappableArea(device, settingsList, signOutRow);
  await signOutRow.tap();

  const alert = screen.getByRole('alert');
  await expect(alert.getByRole('button', 'Cancel')).toBeVisible();
  await alert.getByRole('button', 'Cancel').tap();
  await expect(settingsList).toBeVisible();

  await signOutRow.tap();
  await expect(alert.getByRole('button', 'Sign Out')).toBeVisible();
  await alert.getByRole('button', 'Sign Out').tap();
  await expect(screen.getByTestId('sign-in')).toBeVisible();
}
