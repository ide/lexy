// Runs the Contract tests beside this file with `exact test`, each file in a process of its own
import { mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { notingCopy } from './coverage.mjs';
import { answers, launches } from './fixtures.ts';

const folder = import.meta.dirname;
const files = readdirSync(folder).filter(file => file.endsWith('.test.contract'));

export async function build(context) {
  if (context.isCovered) {
    await notingCopy(context);
  }
}

export async function run(context) {
  const [results, notes] = await Promise.all([runFiles(context, context.app), context.isCovered ? takeNotes(context) : undefined]);
  return {
    passed: results.every(result => result.code === 0),
    output: results.filter(result => result.code !== 0).map(result => `${result.file}\n${result.output}`).join('\n'),
    count: results.reduce((count, result) => count + result.count, 0),
    // `exact test` times no test of its own
    tests: results.map(({ file, ms }) => ({ name: file, ms })),
    notes,
  };
}

async function runFiles({ tool, exec }, app, change = text => text) {
  using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-contract-'));
  return await Promise.all(files.map(async file => {
    const test = resolve(stage.path, file);
    writeFileSync(test, change(withAnswers(file)));
    const start = performance.now();
    const { code, stdout, stderr } = await exec(tool('exact'), ['test', test], { cwd: app });
    const [, count = 0] = /^(\d+) tests?,/m.exec(stdout) ?? [];
    return { file, code, count: Number(count), ms: performance.now() - start, output: stdout + stderr };
  }));
}

// `exact test` shows a state only where a test expects something else of it, so end each test that way
async function takeNotes(context) {
  const { folder } = await notingCopy(context);
  const askForNotes = text => text.split(/^(?=test ")/m).map((test, i) => (i === 0 ? test : `${test.trimEnd()}\n  expect state ran == ""\n\n`)).join('');
  const results = await runFiles(context, folder, askForNotes);
  return results.flatMap(({ output }) => Array.from(output.matchAll(/ state ran: expected == "", got "([01]+)"/g), ([, note]) => note));
}

// Write out the JSON of each answer that a test names, and of the set that its file launches with
function withAnswers(file) {
  const answer = (source, name, line) => {
    const json = answers[source]?.[name];
    if (json === undefined) {
      throw new Error(`${file}:${line}: fixtures.ts has no answer ${name} for ${source}.`);
    }
    return `answer source "${source}" with ${JSON.stringify(json)}`;
  };
  return readFileSync(resolve(folder, file), 'utf8').split('\n').flatMap((text, i) => {
    const launch = /^answer sources with (\w+)$/.exec(text);
    if (launch) {
      return Object.entries(launches[launch[1]]).map(([source, name]) => answer(source, name, i + 1));
    }
    const [, indent, source, name] = /^(\s*)answer source "(\w+)" with (\w+)$/.exec(text) ?? [];
    return source ? indent + answer(source, name, i + 1) : text;
  }).join('\n');
}
