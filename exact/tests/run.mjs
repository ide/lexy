// Runs the app's tests for `bun exact.mjs test`, which exact/README.md describes. Each layer has a module beside its tests
// that exports `build` and `run`.
import { spawn } from 'node:child_process';
import { loadavg } from 'node:os';
import process from 'node:process';

import { coverage } from './contract/coverage.mjs';
import * as contract from './contract/layer.mjs';
import * as hostless from './hostless/layer.mjs';
import * as swift from './swift/layer.mjs';
import * as tla from './tla/layer.mjs';
import * as types from './types.mjs';
import * as typescript from './typescript/layer.mjs';

const LAYERS = { types, typescript, tla, contract, hostless, swift };

export function areArguments(args) {
  return args.every(arg => arg in LAYERS || arg === '--timings' || arg === '--coverage');
}

/** Runs the layers named in `args`, or all of them, and returns whether every test passed */
export async function runTests(args, context) {
  const names = args.filter(arg => arg in LAYERS);
  const layers = names.length > 0 ? names : Object.keys(LAYERS);
  const isTimed = args.includes('--timings');
  const isCovered = args.includes('--coverage');
  const start = performance.now();
  const results = [];
  if (isTimed) {
    // One after another, so that none slows another down
    console.log(`Load averages: ${loadavg().map(load => load.toFixed(2)).join(' ')}`);
    for (const name of layers) {
      results.push(await runLayer(name, { ...context, exec, isTimed, isCovered }));
    }
  } else {
    results.push(...await Promise.all(layers.map(name => runLayer(name, { ...context, exec, isTimed, isCovered }))));
  }
  // The layers that run the compiled app each show a part of what the tests reach
  const noted = results.filter(result => result.notes);
  if (noted.length > 0) {
    console.log(`The actions of the app, in ${noted.map(result => result.name).join(' and ')}`);
    printCoverage(await coverage({ ...context, exec }, noted.flatMap(result => result.notes)));
  }
  const failed = results.filter(result => !result.passed);
  console.log(`${failed.length > 0 ? `Failed: ${failed.map(result => result.name).join(', ')}` : 'Passed'} in ${seconds(performance.now() - start)}`);
  return failed.length === 0;
}

async function runLayer(name, context) {
  const start = performance.now();
  let built;
  let result;
  try {
    await LAYERS[name].build(context);
    built = performance.now();
    // Stop a test that hangs, as a deadlock would
    result = await LAYERS[name].run({ ...context, exec: (command, args, options) => exec(command, args, { timeout: 30_000, ...options }) });
  } catch (e) {
    result = { passed: false, output: e.message, tests: [] };
  }
  const end = performance.now();
  if (!result.passed) {
    console.log(result.output.trimEnd());
  }
  const times = built ? `built in ${seconds(built - start)}, ran in ${seconds(end - built)}` : `did not build, after ${seconds(end - start)}`;
  const count = result.count ?? result.tests.length;
  console.log(`${name.padEnd(12)}${result.passed ? 'passed' : 'FAILED'}  ${count > 0 ? `${count} tests, ` : ''}${times}`);
  if (context.isTimed) {
    for (const test of result.tests.toSorted((a, b) => b.ms - a.ms).slice(0, 10)) {
      console.log(`${seconds(test.ms).padStart(12)}  ${test.name}`);
    }
  }
  if (result.coverage) {
    printCoverage(result.coverage);
  }
  return { name, passed: result.passed, notes: result.notes };
}

/** Prints what share of each file ran, with the lines at which the rest begins */
function printCoverage(files) {
  const names = Object.keys(files[0].measures);
  const width = Math.max(...files.map(({ file }) => file.length));
  const total = Object.fromEntries(names.map(name => [name, [0, 1].map(i => files.reduce((sum, { measures }) => sum + measures[name][i], 0))]));
  const print = (file, cells, rest) => console.log(`  ${file.padEnd(width)}${cells.map(cell => cell.padStart(11)).join('')}  ${rest}`.trimEnd());
  const share = ([covered, count]) => `${count === 0 ? '100.0' : (Math.floor(1000 * covered / count) / 10).toFixed(1)}%`;
  print('', names, 'not covered, from line');
  for (const { file, measures, missing } of files) {
    print(file, names.map(name => share(measures[name])), [...new Set(missing)].join(' '));
  }
  if (files.length > 1) {
    print('all', names.map(name => share(total[name])), '');
  }
}

/** Runs a command and returns its exit code and what it printed. With `check`, a failure throws that instead. */
function exec(command, args, { cwd, env, check = false, timeout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.on('error', e => reject(new Error(`Could not start ${command}. ${e.message}. Check EXACT3 and the tools listed in exact/README.md.`)));
    child.on('close', (code, signal) => {
      if (signal) {
        stderr += `\n${command} ${signal === 'SIGKILL' && timeout ? `did not finish in ${seconds(timeout)}` : `stopped with ${signal}`}.\n`;
      }
      if (check && code !== 0) {
        reject(new Error(`${[command, ...args].join(' ').slice(0, 200)} exited with ${code}.\n${stdout}${stderr}`));
      } else {
        resolve({ code, stdout, stderr });
      }
    });
  });
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(ms < 100 ? 3 : 2)} s`;
}
