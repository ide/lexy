// Checks the TypeScript of the tests, and the answers that they give the app, against the types that Exact makes from the
// app's Contract
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';

export async function build() {}

export async function run({ exec }) {
  const tsc = compiler();
  const projects = [import.meta.dirname];
  if (existsSync(resolve(import.meta.dirname, '../../node_modules/e2e'))) {
    projects.push(resolve(import.meta.dirname, 'e2e'));
  }
  const results = await Promise.all(projects.map(project => exec(tsc, ['-p', project])));
  return {
    passed: results.every(({ code }) => code === 0),
    output: results.map(({ stdout, stderr }) => stdout + stderr).join(''),
    tests: [],
  };
}

// Exact's own TypeScript compiler, from the folder where its build finds it
function compiler() {
  const cache = resolve(process.env.XDG_CACHE_HOME ?? resolve(homedir(), '.cache'), 'exact/ts-tools');
  const tools = process.env.EXACT_TS_TOOLS_DIR ?? resolve(cache, readdirSync(cache).filter(name => name.includes('-tsc-')).toSorted().at(-1));
  return resolve(tools, 'lib/tsc');
}
