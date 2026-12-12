#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';

const app = import.meta.dirname;
const exact = resolve(app, process.env.EXACT3 ?? '../../../exact3');
const tool = name => resolve(exact, 'target/debug', name);
const [command, ...args] = process.argv.slice(2);

function run(executable, argv, cwd = app) {
  const result = spawnSync(executable, argv, { cwd, stdio: 'inherit' });
  if (result.error) {
    console.error(`Could not start ${executable}. ${result.error.message}. Check EXACT3 and build the tools listed in exact/README.md.`);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (!['check', 'build', 'ios'].includes(command) || args.length) {
  console.error('Usage: bun exact.mjs check | build | ios');
  console.error('The Exact3 iOS command targets the simulator. Use the main branch for device archives.');
  process.exit(2);
}

run(tool('contract'), ['types', 'app.contract', '-o', 'app.contract.d.ts']);
run(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', 'app.plan']);
if (command === 'check') {
  for (const check of ['auth', 'closures', 'data-flow', 'demo', 'independent-reads', 'maps-preference', 'session-log', 'session']) {
    run(process.execPath, [check + '.check.ts']);
  }
}
if (command === 'ios') {
  run(tool('exact-apple-tool'), ['build', 'simulator', '--app', resolve(app, 'app.contract')], exact);
}
