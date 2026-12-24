// Runs the TLA-ts state-machine models beside this file, each in its own single-worker TLC process
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const folder = import.meta.dirname;
const files = readdirSync(folder).filter(file => file.endsWith('.tla.ts')).toSorted();

export async function build() {}

export async function run({ app, exec }) {
  const binary = resolve(app, '../../node_modules/.bin/tla');
  if (!existsSync(binary)) {
    return {
      passed: false,
      output: `Could not find ${binary}. Run \`pnpm install\` at the repository root to install TLA-ts.\n`,
      tests: [],
    };
  }
  const results = await Promise.all(files.map(async file => {
    const start = performance.now();
    // `-noTE` avoids writing trace-exploration files on failure; `-workers 1` avoids worker-pool hangs while files run in parallel
    const { code, stdout, stderr } = await exec(binary, ['-noTE', '-workers', '1', file], { cwd: folder });
    return { file, code, ms: performance.now() - start, output: stdout + stderr };
  }));
  return {
    passed: results.every(result => result.code === 0),
    output: results.filter(result => result.code !== 0).map(result => `${result.file}\n${result.output}`).join('\n'),
    tests: results.map(({ file, ms }) => ({ name: file, ms })),
  };
}
