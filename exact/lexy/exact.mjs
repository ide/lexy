#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';

const app = import.meta.dirname;
const exact = resolve(app, process.env.EXACT3 ?? '../../../exact3');
const tool = name => resolve(exact, 'target/debug', name);
const [command, ...args] = process.argv.slice(2);

function run(executable, argv, cwd = app, capture = false) {
  // Send a child's output to stderr: stdout carries only the bundle path, which exact/ci/ios.sh reads
  const result = spawnSync(executable, argv, { cwd, stdio: ['inherit', capture ? 'pipe' : 2, 'inherit'], encoding: 'utf8' });
  if (result.error) {
    console.error(`Could not start ${executable}. ${result.error.message}. Check EXACT3 and build the tools listed in exact/README.md.`);
  }
  if (result.status !== 0) {
    if (capture) {
      process.stderr.write(result.stdout);
    }
    process.exit(result.status ?? 1);
  }
  return result.stdout;
}

// Package one asset catalog for the simulator and device. UIKit resolves the
// launch background before Exact knows which account and route to display.
function compileAssets(bundle, manifest, platform) {
  using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-assets-'));
  const catalog = resolve(stage.path, 'Assets.xcassets');
  const icons = resolve(catalog, 'AppIcon.appiconset');
  const colors = resolve(catalog, 'LaunchBackground.colorset');
  const info = { author: 'xcode', version: 1 };
  mkdirSync(icons, { recursive: true });
  mkdirSync(colors);
  copyFileSync(resolve(app, manifest.icons[0].src), resolve(icons, 'icon.png'));
  writeFileSync(resolve(icons, 'Contents.json'), JSON.stringify({
    info, images: [{ filename: 'icon.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }],
  }));
  writeFileSync(resolve(colors, 'Contents.json'), JSON.stringify({
    info, colors: [
      { idiom: 'universal', color: launchColor(manifest.background_color) },
      { idiom: 'universal', color: launchColor(manifest.color_scheme_dark.background_color),
        appearances: [{ appearance: 'luminosity', value: 'dark' }] },
    ],
  }));
  const partial = resolve(stage.path, 'icons.plist');
  run('xcrun', ['actool', catalog, '--platform', platform, '--minimum-deployment-target', manifest.host.ios.minimumOS,
    '--target-device', 'iphone', '--app-icon', 'AppIcon', '--compile', bundle, '--output-partial-info-plist', partial], app, true);
  run('/usr/libexec/PlistBuddy', ['-c', `Merge '${partial}'`, resolve(bundle, 'Info.plist')]);
}

function launchColor(hex) {
  const [red, green, blue] = hex.slice(1).match(/../g).map(pair => '0x' + pair);
  return { 'color-space': 'srgb', components: { red, green, blue, alpha: '1.000' } };
}

if (!['check', 'build', 'ios', 'device'].includes(command) || args.length) {
  console.error('Usage: bun exact.mjs check | build | ios | device');
  console.error('Use ios for the simulator or device for an unsigned iPhone app.');
  process.exit(2);
}

run(tool('contract'), ['types', 'app.contract', '-o', 'app.contract.d.ts']);
if (command === 'check' || command === 'build') {
  run(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', 'app.plan']);
}
if (command === 'check') {
  for (const check of ['auth', 'background-refresh', 'closures', 'data-flow', 'demo', 'independent-reads', 'maps-preference', 'session-log', 'session']) {
    run(process.execPath, [check + '.check.ts']);
  }
  if (process.platform === 'darwin') {
    using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-check-'));
    const storageCheck = resolve(stage.path, 'storage-check');
    run('xcrun', ['swiftc', 'modules/apple/Storage.swift', '../experiments/StorageCheck.swift', '-o', storageCheck]);
    run(storageCheck, []);
  }
}
if (command === 'ios' || command === 'device') {
  const target = command === 'ios' ? 'simulator' : 'device';
  const report = run(tool('exact-apple-tool'), ['build', target, 'core', '--app', resolve(app, 'app.contract')], exact, true);
  const { bundle } = JSON.parse(report).result;
  const plist = resolve(bundle, 'Info.plist');
  const set = (key, type, value) => run('plutil', ['-replace', key, type, value, plist]);
  copyFileSync(resolve(app, 'PrivacyInfo.xcprivacy'), resolve(bundle, 'PrivacyInfo.xcprivacy'));
  const manifest = JSON.parse(readFileSync(resolve(app, 'app.json'), 'utf8'));
  if (manifest.frame_health?.mode === 'core') {
    for (const [key, directory] of [['ExactCommit', exact], ['ExactAppCommit', app]]) {
      const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' });
      if (revision.status === 0) {
        set(key, '-string', revision.stdout.trim());
      }
    }
    set('ExactBuildTime', '-string', new Date().toISOString());
    set('ExactProduction', '-bool', 'YES');
  }
  compileAssets(bundle, manifest, command === 'ios' ? 'iphonesimulator' : 'iphoneos');
  set('UILaunchScreen', '-json', JSON.stringify({ UIColorName: 'LaunchBackground' }));
  set('CFBundleDisplayName', '-string', 'Lexy');
  set('CFBundleURLTypes', '-json', JSON.stringify([{ CFBundleURLSchemes: ['lexy'] }]));
  set('UIStatusBarHidden', '-bool', 'NO');
  set('LSApplicationQueriesSchemes', '-json', JSON.stringify(['maps', 'comgooglemaps', 'waze']));
  const bundleId = run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist], app, true).trim();
  set('UIBackgroundModes', '-json', JSON.stringify(['fetch']));
  set('BGTaskSchedulerPermittedIdentifiers', '-json', JSON.stringify([`${bundleId}.refresh`]));
  // Exact3 builds for iOS 16 on iPhone and iPad; apply the host that app.json names
  const ios = manifest.host?.ios ?? {};
  if (ios.minimumOS) {
    set('MinimumOSVersion', '-string', ios.minimumOS);
  }
  if (ios.deviceFamily) {
    const families = { iphone: 1, ipad: 2 };
    const unknown = ios.deviceFamily.filter(name => !(name in families));
    if (unknown.length) {
      console.error(`app.json names unknown iOS device families: ${unknown.join(', ')}. Use "iphone" or "ipad".`);
      process.exit(1);
    }
    set('UIDeviceFamily', '-json', JSON.stringify(ios.deviceFamily.map(name => families[name])));
  }
  if (command === 'ios') {
    run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements', bundle]);
    run('codesign', ['--verify', '--strict', bundle]);
  }
  console.log(bundle);
}
