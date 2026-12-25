import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expoSimulators, type ExpoSimulatorsOptions } from '@e2e-dev/eas';
import type { DeviceProvider } from '@e2e-dev/mobile';

export const BUNDLE_ID = 'app.ide.lexy.exact';
export const DEFAULT_EXPO_DEVICE = 'iPhone Duo';

export type E2eProvider = 'local' | 'expo';

export interface ResolveConfigOptions {
  readonly appConfigPath?: string;
  readonly exactRoot?: string;
  readonly createExpoSimulators?: (options?: ExpoSimulatorsOptions) => DeviceProvider;
}

const DEFAULT_APP_CONFIG_PATH = resolve(import.meta.dirname, '../../../app.json');

export function resolveDevice(
  env: NodeJS.ProcessEnv,
  options: ResolveConfigOptions = {},
): string | DeviceProvider | undefined {
  if (resolveProvider(env) === 'expo') {
    const create = options.createExpoSimulators ?? expoSimulators;
    return create({
      device: envValue(env, 'E2E_DEVICE') ?? DEFAULT_EXPO_DEVICE,
      buildId: envValue(env, 'E2E_EAS_BUILD_ID'),
      applicationArchiveUrl: envValue(env, 'E2E_EAS_ARCHIVE_URL'),
      projectId: envValue(env, 'E2E_EAS_PROJECT_ID') ?? readDefaultProjectId(options.appConfigPath),
    });
  }
  return envValue(env, 'E2E_DEVICE');
}

export function resolveAppPath(env: NodeJS.ProcessEnv, options: ResolveConfigOptions = {}): string | undefined {
  // Let Expo Simulators install its own EAS build or archive directly when one is named
  if (usesRemoteExpoBuild(env)) {
    return undefined;
  }
  const explicit = envValue(env, 'E2E_APP_PATH');
  if (explicit !== undefined) {
    return resolve(explicit);
  }
  const exactRoot = options.exactRoot ?? resolve(import.meta.dirname, envValue(env, 'EXACT3') ?? '../../../../exact');
  const built = resolve(exactRoot, 'target/skelios/simulator-lexy-core-release/Lexy.app');
  return existsSync(built) ? built : undefined;
}

/** Skip worker reinstall on Expo Simulators because each leased simulator already starts with the build installed */
export function shouldInstallApp(env: NodeJS.ProcessEnv): boolean {
  if (envValue(env, 'E2E_SKIP_INSTALL') === '1') {
    return false;
  }
  return resolveProvider(env) !== 'expo';
}

/** Skip building a local simulator bundle when a path or remote Expo build or archive is supplied */
export function shouldBuildLocalApp(env: NodeJS.ProcessEnv): boolean {
  if (envValue(env, 'E2E_APP_PATH') !== undefined) {
    return false;
  }
  return !usesRemoteExpoBuild(env);
}

export function resolveProvider(env: NodeJS.ProcessEnv): E2eProvider {
  const raw = envValue(env, 'E2E_PROVIDER');
  if (raw === undefined || raw === 'local') {
    return 'local';
  }
  if (raw === 'expo') {
    return 'expo';
  }
  throw new Error(
    `Unsupported E2E_PROVIDER ${JSON.stringify(raw)}. Leave it unset (or set "local") to use local simulators during development, or set "expo" to use Expo Simulators in CI.`,
  );
}

/** Read `expo.extra.eas.projectId` from the root `app.json` because `e2e` sets `projectRoot` to `exact/tests/e2e/` */
export function readDefaultProjectId(appConfigPath: string = DEFAULT_APP_CONFIG_PATH): string | undefined {
  if (!existsSync(appConfigPath)) {
    return undefined;
  }
  const parsed = JSON.parse(readFileSync(appConfigPath, 'utf8')) as {
    expo?: { extra?: { eas?: { projectId?: unknown } } };
  };
  const projectId = parsed.expo?.extra?.eas?.projectId;
  return typeof projectId === 'string' && projectId.trim() !== '' ? projectId.trim() : undefined;
}

function usesRemoteExpoBuild(env: NodeJS.ProcessEnv): boolean {
  if (resolveProvider(env) !== 'expo') {
    return false;
  }
  return envValue(env, 'E2E_EAS_BUILD_ID') !== undefined || envValue(env, 'E2E_EAS_ARCHIVE_URL') !== undefined;
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}
