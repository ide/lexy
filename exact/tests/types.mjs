// Checks the TypeScript of the tests, and the answers that they give the app, against the types that Exact makes from the
// app's Contract
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';

export async function build() {}

export async function run({ exec }) {
  const { code, stdout, stderr } = await exec(compiler(), ['-p', import.meta.dirname]);
  return { passed: code === 0, output: stdout + stderr, tests: [] };
}

// Exact's own TypeScript compiler, from the folder where its build finds it
function compiler() {
  const cache = resolve(process.env.XDG_CACHE_HOME ?? resolve(homedir(), '.cache'), 'exact/ts-tools');
  const tools = process.env.EXACT_TS_TOOLS_DIR ?? resolve(cache, readdirSync(cache).filter(name => name.includes('-tsc-')).toSorted().at(-1));
  return resolve(tools, 'lib/tsc');
}
