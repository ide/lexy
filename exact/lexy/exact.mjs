#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';

const app = import.meta.dirname;
const exact = resolve(app, process.env.EXACT3 ?? '../../../exact3');
const tool = name => resolve(exact, 'target/debug', name);
const [command, ...args] = process.argv.slice(2);

function run(executable, argv, cwd = app, capture = false) {
  const result = spawnSync(executable, argv, { cwd, stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8' });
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

if (!['check', 'build', 'ios', 'device'].includes(command) || args.length) {
  console.error('Usage: bun exact.mjs check | build | ios | device');
  console.error('Use ios for the simulator or device for an unsigned iPhone app.');
  process.exit(2);
}

run(tool('contract'), ['types', 'app.contract', '-o', 'app.contract.d.ts']);
run(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', 'app.plan']);
if (command === 'check') {
  for (const check of ['auth', 'closures', 'data-flow', 'demo', 'independent-reads', 'maps-preference', 'session-log', 'session']) {
    run(process.execPath, [check + '.check.ts']);
  }
}
if (command === 'ios' || command === 'device') {
  const target = command === 'ios' ? ['simulator'] : ['device', 'core'];
  const report = run(tool('exact-apple-tool'), ['build', ...target, '--app', resolve(app, 'app.contract')], exact, true);
  const { bundle } = JSON.parse(report).result;
  const plist = resolve(bundle, 'Info.plist');
  const set = (key, type, value) => run('plutil', ['-replace', key, type, value, plist]);
  set('CFBundleDisplayName', '-string', 'Lexy');
  set('CFBundleURLTypes', '-json', JSON.stringify([{ CFBundleURLSchemes: ['lexy'] }]));
  set('UIStatusBarHidden', '-bool', 'NO');
  set('LSApplicationQueriesSchemes', '-json', JSON.stringify(['maps', 'comgooglemaps', 'waze']));
  if (command === 'ios') {
    run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements', bundle]);
    run('codesign', ['--verify', '--strict', bundle]);
  }
  console.log(bundle);
}
