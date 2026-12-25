// Runs the tests beside this file, which call the app's TypeScript on a phone in memory: in Bun, or for coverage in Node, as
// Bun counts no branches
import { existsSync, mkdtempDisposableSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import process from 'node:process';

const folder = import.meta.dirname;

export async function build() {}

export async function run({ app, exec, isCovered }) {
  using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-typescript-'));
  const report = resolve(stage.path, 'report.xml');
  const lines = resolve(stage.path, 'lcov.info');
  const files = testFiles();
  const [command, args] = isCovered ? ['node', nodeArguments(app, report, lines, files)]
    : [process.execPath, [`--config=${resolve(app, 'bunfig.toml')}`, 'test', '--isolate', '--parallel', '--reporter=junit', `--reporter-outfile=${report}`, ...files]];
  const { code, stdout, stderr } = await exec(command, args, { cwd: folder });
  const cases = code === 0 ? readFileSync(report, 'utf8').matchAll(/<testcase name="([^"]*)" [^>]*?time="([\d.]+)"/g) : [];
  return {
    passed: code === 0,
    output: stdout + stderr,
    tests: Array.from(cases, ([, name, time]) => ({ name: name.replaceAll('&apos;', '\'').replaceAll('&quot;', '"'), ms: Number(time) * 1000 })),
    coverage: isCovered && code === 0 ? coverage(app, readFileSync(lines, 'utf8')) : undefined,
  };
}

function testFiles() {
  const files = readdirSync(folder).filter(file => file.endsWith('.test.ts')).map(file => resolve(folder, file));
  if (existsSync(resolve(folder, '../../../node_modules/@e2e-dev/eas'))) {
    files.push(resolve(folder, '../e2e/config.test.ts'));
  }
  return files;
}

function nodeArguments(app, report, lines, files) {
  return [
    '--no-warnings', '--import', resolve(folder, 'hooks.mjs'), '--test', '--experimental-test-coverage',
    `--test-coverage-include=${resolve(app, '**/*.ts')}`, `--test-coverage-exclude=${resolve(app, '*.d.ts')}`,
    ...[['junit', report], ['lcov', lines], ['spec', 'stdout']].flatMap(([reporter, file]) => [`--test-reporter=${reporter}`, `--test-reporter-destination=${file}`]),
    ...files,
  ];
}

/** Reads what ran from a report in LCOV's format */
function coverage(app, report) {
  return report.split('end_of_record').filter(record => record.includes('SF:')).map(record => {
    const number = name => Number(new RegExp(`^${name}:(\\d+)$`, 'm').exec(record)?.[1] ?? 0);
    const missed = pattern => Array.from(record.matchAll(pattern), ([, line]) => Number(line));
    const functions = new Map(Array.from(record.matchAll(/^FN:(\d+),(.*)$/gm), ([, line, name]) => [name, Number(line)]));
    return {
      file: relative(app, resolve(folder, /^SF:(.*)$/m.exec(record)[1])),
      measures: { lines: [number('LH'), number('LF')], branches: [number('BRH'), number('BRF')], functions: [number('FNH'), number('FNF')] },
      missing: [
        ...missed(/^DA:(\d+),0$/gm), ...missed(/^BRDA:(\d+),\d+,\d+,0$/gm), ...Array.from(record.matchAll(/^FNDA:0,(.*)$/gm), ([, name]) => functions.get(name)),
      ].sort((a, b) => a - b),
    };
  }).sort((a, b) => a.file.localeCompare(b.file));
}
