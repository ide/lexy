import process from 'node:process';
import { mobile } from '@e2e-dev/mobile';
import { defineConfig } from 'e2e';
import { BUNDLE_ID, resolveAppPath, resolveDevice } from './config.ts';

export default defineConfig({
  projectId: 'lexy-exact',
  tests: '*.e2e.ts',
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 240_000,
  launchTimeout: 90_000,
  actionTimeout: 30_000,
  assertionTimeout: 15_000,
  trace: 'retain-on-failure',
  video: 'off',
  cache: 'off',
  targets: [
    {
      name: 'ios',
      engine: mobile({
        platform: 'ios',
        device: resolveDevice(process.env),
        // Skip post-run touch overlay rendering so hosted daemons finish teardown within cleanupTimeout
        videoTouches: false,
      }),
      app: {
        bundleId: BUNDLE_ID,
        appPath: resolveAppPath(process.env),
        linkBase: 'lexy://',
      },
    },
  ],
});
