#!/usr/bin/env bun
import { partialDeepStrictEqual } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';

const app = import.meta.dirname;
const repo = resolve(app, '../..');
const exact = resolve(app, process.env.EXACT3 ?? '../../../exact');
const tool = name => resolve(exact, 'target/debug', name);
const [command, ...args] = process.argv.slice(2);
const tests = ['check', 'test'].includes(command) ? await import('../tests/run.mjs') : undefined;

if (!['check', 'test', 'e2e', 'build', 'ios', 'device'].includes(command)
  || (command === 'test' ? !tests.areArguments(args) : command !== 'e2e' && args.length > 0)) {
  console.error('Usage: bun exact.mjs check | test [layer]... [--timings] [--coverage] | e2e [args...] | build | ios | device');
  console.error('Use ios for the simulator, device for an unsigned iPhone app, or e2e for simulator E2E tests. exact/README.md describes the layers.');
  process.exit(2);
}

if (command === 'e2e') {
  runE2e(args);
  process.exit(0);
}

run(tool('contract'), ['types', 'app.contract', '-o', 'app.contract.d.ts']);
run(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', 'app.plan']);
if (tests) {
  process.exitCode = await tests.runTests(command === 'check' ? ['types', 'typescript'] : args, { app, exact, tool }) ? 0 : 1;
} else if (command !== 'build') {
  console.log(buildApp(command === 'ios'));
}

// Run simulator E2E tests through @e2e-dev/mobile, building a fresh simulator bundle unless one is supplied
function runE2e(e2eArgs) {
  const env = { ...process.env };
  const provider = env.E2E_PROVIDER?.trim() || 'local';
  if (provider !== 'local' && provider !== 'expo') {
    console.error(`Unsupported E2E_PROVIDER ${JSON.stringify(provider)}. Leave it unset (or set "local") for local simulators, or set "expo" for Expo Simulators in CI.`);
    process.exit(2);
  }
  const usesRemoteBuild = provider === 'expo' && Boolean(env.E2E_EAS_BUILD_ID?.trim() || env.E2E_EAS_ARCHIVE_URL?.trim());
  if (!env.E2E_APP_PATH?.trim() && !usesRemoteBuild) {
    run(tool('contract'), ['types', 'app.contract', '-o', 'app.contract.d.ts']);
    run(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', 'app.plan']);
    env.E2E_APP_PATH = buildApp(true);
  }
  const binary = resolve(repo, 'node_modules/.bin/e2e');
  const result = spawnSync(binary, ['run', '--config', 'exact/tests/e2e/e2e.config.ts', ...e2eArgs], {
    cwd: repo,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`Could not start ${binary}. ${result.error.message}. Run pnpm install at the repository root.`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

// Build the app with Exact, add what Exact's build of it leaves out, and return the bundle's path
function buildApp(isSimulator) {
  const report = run(tool('exact-apple-tool'), ['build', isSimulator ? 'simulator' : 'device', 'core', '--app', resolve(app, 'app.contract')], { cwd: exact, capture: true });
  const { bundle } = JSON.parse(report).result;
  const manifest = JSON.parse(readFileSync(resolve(app, 'app.json'), 'utf8'));
  copyFileSync(resolve(app, 'PrivacyInfo.xcprivacy'), resolve(bundle, 'PrivacyInfo.xcprivacy'));
  compileAssets(bundle, manifest, isSimulator ? 'iphonesimulator' : 'iphoneos');
  checkInfo(bundle, manifest);
  const set = (key, type, value) => run('plutil', ['-replace', key, type, value, resolve(bundle, 'Info.plist')]);
  set('CFBundleDisplayName', '-string', 'Lexy');
  // iPhone only
  set('UIDeviceFamily', '-json', '[1]');
  set('UISupportedInterfaceOrientations', '-json', JSON.stringify(['Portrait', 'LandscapeLeft', 'LandscapeRight'].map(name => `UIInterfaceOrientation${name}`)));
  set('UILaunchScreen', '-json', JSON.stringify({ UIColorName: 'LaunchBackground' }));
  set('LSApplicationQueriesSchemes', '-json', JSON.stringify(['maps', 'comgooglemaps', 'waze']));
  // Unlock ProMotion frame rates above 60 Hz for Core Animation transitions on iPhone
  set('CADisableMinimumFrameDurationOnPhone', '-bool', 'YES');
  if (isSimulator) {
    run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements', bundle]);
    run('codesign', ['--verify', '--strict', bundle]);
  }
  return bundle;
}

// Check what Exact makes of app.json, as iOS shows what is missing only once the app runs. It ends an app that registers a
// background task which the app does not list, and ignores a link whose scheme no app has.
function checkInfo(bundle, manifest) {
  const info = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', resolve(bundle, 'Info.plist')], { capture: true }));
  const needed = {
    CFBundleIdentifier: manifest.app.id,
    MinimumOSVersion: manifest.host.ios.minimumOS,
    CFBundleIcons: { CFBundlePrimaryIcon: { CFBundleIconName: 'AppIcon' } },
    CFBundleURLTypes: [{ CFBundleURLSchemes: manifest.protocol_handlers.map(({ protocol }) => protocol) }],
    BGTaskSchedulerPermittedIdentifiers: manifest.background_tasks.map(({ id }) => `${manifest.app.id}.${id}`),
    UIBackgroundModes: ['fetch'],
    UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false },
  };
  let isComplete = true;
  for (const [key, value] of Object.entries(needed)) {
    try {
      partialDeepStrictEqual(info[key], value);
    } catch {
      console.error(`The app's Info.plist has ${key} ${JSON.stringify(info[key])}, and Lexy needs ${JSON.stringify(value)}. Compare app.json with contract/reference/APP-JSON.md in Exact.`);
      isComplete = false;
    }
  }
  if (!isComplete) {
    process.exit(1);
  }
}

// Compile the icon and the launch screen's color into one catalog, the only one that a bundle can hold
function compileAssets(bundle, manifest, platform) {
  using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-assets-'));
  const catalog = resolve(stage.path, 'Assets.xcassets');
  const icon = resolve(catalog, 'AppIcon.appiconset');
  const color = resolve(catalog, 'LaunchBackground.colorset');
  const info = { author: 'xcode', version: 1 };
  mkdirSync(icon, { recursive: true });
  mkdirSync(color);
  copyFileSync(resolve(app, manifest.icons[0].src), resolve(icon, 'icon.png'));
  writeFileSync(resolve(icon, 'Contents.json'), JSON.stringify({
    info, images: [{ filename: 'icon.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }],
  }));
  writeFileSync(resolve(color, 'Contents.json'), JSON.stringify({
    info, colors: [
      { idiom: 'universal', color: catalogColor(manifest.background_color) },
      { idiom: 'universal', color: catalogColor(manifest.color_scheme_dark.background_color),
        appearances: [{ appearance: 'luminosity', value: 'dark' }] },
    ],
  }));
  const icons = resolve(stage.path, 'icons.plist');
  run('xcrun', ['actool', catalog, '--platform', platform, '--minimum-deployment-target', manifest.host.ios.minimumOS,
    '--target-device', 'iphone', '--app-icon', 'AppIcon', '--compile', bundle, '--output-partial-info-plist', icons], { capture: true });
  // Name the icon for an iPad, which runs iPhone apps too. Exact has named it for the iPhone, and PlistBuddy says so.
  run('/usr/libexec/PlistBuddy', ['-c', `Merge '${icons}'`, resolve(bundle, 'Info.plist')]);
}

function catalogColor(hex) {
  const [red, green, blue] = hex.slice(1).match(/../g).map(pair => `0x${pair}`);
  return { 'color-space': 'srgb', components: { red, green, blue, alpha: '1.000' } };
}

function run(executable, argv, { cwd = app, capture = false } = {}) {
  // Send a child's output to stderr: stdout carries only the bundle's path, which exact/ci/ios.sh reads
  const result = spawnSync(executable, argv, { cwd, stdio: ['inherit', capture ? 'pipe' : 2, 'inherit'], encoding: 'utf8' });
  if (result.error) {
    console.error(`Could not start ${executable}. ${result.error.message}. Check EXACT3 and build the tools listed in exact/README.md.`);
  }
  if (result.status !== 0) {
    if (capture) {
      process.stderr.write(result.stdout ?? '');
    }
    process.exit(result.status ?? 1);
  }
  return result.stdout;
}
