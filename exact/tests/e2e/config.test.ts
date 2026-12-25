import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { ExpoSimulatorsOptions } from '@e2e-dev/eas';
import type { DeviceProvider } from '@e2e-dev/mobile';
import {
  DEFAULT_EXPO_DEVICE,
  readDefaultProjectId,
  resolveAppPath,
  resolveDevice,
  resolveProvider,
  shouldBuildLocalApp,
  shouldInstallApp,
} from './config.ts';

test('defaults to local simulators for development and ignores stray EAS build env vars', (): void => {
  using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-e2e-config-'));
  const bundle = resolve(stage.path, 'target/skelios/simulator-lexy-core-release/Lexy.app');
  mkdirSync(bundle, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    E2E_DEVICE: 'iPhone Duo',
    E2E_EAS_BUILD_ID: 'stray-build-id',
  };

  assert.equal(resolveProvider(env), 'local');
  assert.equal(resolveDevice(env), 'iPhone Duo');
  assert.equal(resolveAppPath(env, { exactRoot: stage.path }), bundle);
  assert.equal(shouldInstallApp(env), true);
  assert.equal(shouldBuildLocalApp(env), true);
  assert.equal(shouldInstallApp({ E2E_SKIP_INSTALL: '1' }), false);
  assert.equal(shouldBuildLocalApp({ E2E_APP_PATH: bundle }), false);
});

test('configures Expo Simulators in CI with app.json projectId fallback and skips redundant reinstall', (): void => {
  const defaultProjectId = readDefaultProjectId();
  assert.ok(defaultProjectId, 'expected root app.json to declare expo.extra.eas.projectId');

  const captured: ExpoSimulatorsOptions[] = [];
  const fakeProvider: DeviceProvider = {
    name: 'expo-simulators',
    async acquire() {
      throw new Error('acquire should not run in unit tests');
    },
    async release() {},
  };
  const createExpoSimulators = (options: ExpoSimulatorsOptions = {}): DeviceProvider => {
    captured.push(options);
    return fakeProvider;
  };

  const buildEnv: NodeJS.ProcessEnv = {
    E2E_PROVIDER: 'expo',
    E2E_EAS_BUILD_ID: 'build-123',
    E2E_APP_PATH: '/tmp/should-be-ignored.app',
  };
  const provider = resolveDevice(buildEnv);
  assert.equal(typeof provider === 'object' && provider?.name, 'expo-simulators');
  assert.equal(resolveDevice(buildEnv, { createExpoSimulators }), fakeProvider);
  assert.deepEqual(captured.at(-1), {
    device: DEFAULT_EXPO_DEVICE,
    buildId: 'build-123',
    applicationArchiveUrl: undefined,
    projectId: defaultProjectId,
  });
  assert.equal(resolveAppPath(buildEnv), undefined);
  assert.equal(shouldInstallApp(buildEnv), false);
  assert.equal(shouldBuildLocalApp(buildEnv), false);

  const archiveEnv: NodeJS.ProcessEnv = {
    E2E_PROVIDER: 'expo',
    E2E_EAS_ARCHIVE_URL: 'https://example.com/Lexy.tar.gz',
    E2E_EAS_PROJECT_ID: 'override-project',
    E2E_DEVICE: 'iPhone 18 Pro',
  };
  assert.equal(resolveDevice(archiveEnv, { createExpoSimulators }), fakeProvider);
  assert.deepEqual(captured.at(-1), {
    device: 'iPhone 18 Pro',
    buildId: undefined,
    applicationArchiveUrl: 'https://example.com/Lexy.tar.gz',
    projectId: 'override-project',
  });
  assert.equal(resolveAppPath(archiveEnv), undefined);
  assert.equal(shouldInstallApp(archiveEnv), false);
  assert.equal(shouldBuildLocalApp(archiveEnv), false);

  const uploadEnv: NodeJS.ProcessEnv = {
    E2E_PROVIDER: 'expo',
    E2E_APP_PATH: '/tmp/Lexy.app',
  };
  assert.equal(resolveAppPath(uploadEnv), resolve('/tmp/Lexy.app'));
  // Expo uploads and installs appPath during acquire(), so the worker fixture must not reinstall it
  assert.equal(shouldInstallApp(uploadEnv), false);
  assert.equal(shouldBuildLocalApp(uploadEnv), false);
  assert.equal(shouldBuildLocalApp({ E2E_PROVIDER: 'expo' }), true);
});

test('rejects unknown E2E_PROVIDER and conflicting Expo build inputs', (): void => {
  assert.throws(() => resolveProvider({ E2E_PROVIDER: 'eas' }), /Unsupported E2E_PROVIDER/);
  assert.throws(
    () =>
      resolveDevice({
        E2E_PROVIDER: 'expo',
        E2E_EAS_BUILD_ID: 'build-123',
        E2E_EAS_ARCHIVE_URL: 'https://example.com/Lexy.tar.gz',
      }),
    /not both/,
  );
});
