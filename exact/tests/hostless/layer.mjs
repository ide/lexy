// Builds and runs the Rust crate beside this file, which runs the compiled app on Exact's engine without a host
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { notingCopy } from '../contract/coverage.mjs';

const crate = import.meta.dirname;
let isLinked = false;
let program;

export async function build(context) {
  const { app, tool, exec, isCovered } = context;
  const plans = plansOf(isCovered);
  mkdirSync(plans, { recursive: true });
  const compiled = isCovered ? (await notingCopy(context)).folder : app;
  for (const file of ['app.plan', 'app.ibc']) {
    copyFileSync(resolve(compiled, file), resolve(plans, file));
  }
  const [, messages] = await Promise.all([
    compileLayout(app, resolve(plans, 'layout.plan'), tool, exec),
    cargo(['test', '--lib', '--no-run', '--message-format=json-render-diagnostics'], context),
  ]);
  program = messages.split('\n').filter(Boolean).map(JSON.parse).findLast(message => message.executable).executable;
}

export async function run({ exec, isTimed, isCovered }) {
  // libtest prints times only with its unstable options, which the variable allows on a stable toolchain
  const args = isTimed ? ['-Zunstable-options', '--report-time'] : [];
  const env = { RUSTC_BOOTSTRAP: '1', LEXY_BUILT: plansOf(isCovered) };
  const notes = resolve(env.LEXY_BUILT, 'notes.txt');
  if (isCovered) {
    writeFileSync(notes, '');
    env.LEXY_NOTES = notes;
  }
  const { code, stdout, stderr } = await exec(program, args, { cwd: crate, env });
  const results = stdout.matchAll(/^test (\S+) \.\.\. \w+(?: <([\d.]+)s>)?$/gm);
  return {
    passed: code === 0,
    output: stdout.replace(/^test .* ok.*\n/gm, '') + stderr,
    tests: Array.from(results, ([, name, time]) => ({ name, ms: Number(time) * 1000 })),
    notes: isCovered ? readFileSync(notes, 'utf8').split('\n').filter(Boolean) : undefined,
  };
}

function plansOf(isCovered) {
  return resolve(crate, isCovered ? 'built/coverage' : 'built');
}

/** Runs cargo on this crate, which has a program for the Swift tests as well, and returns what it printed */
export async function cargo(args, { exact, exec }) {
  if (!isLinked) {
    linkExact(exact);
    isLinked = true;
  }
  const { code, stdout, stderr } = await exec('cargo', args, { cwd: crate });
  if (code !== 0) {
    throw new Error(`cargo ${args[0]} exited with ${code}.\n${stderr}`);
  }
  return stdout;
}

// Cargo.toml reaches Exact's crates through a link, and builds them with the versions in Exact's own lockfile. `bun test`
// looks for tests in every folder but those whose names begin with a dot, also behind links.
function linkExact(exact) {
  const link = resolve(crate, '.exact');
  if (!existsSync(link) || readlinkSync(link) !== exact) {
    try {
      unlinkSync(link);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        throw e;
      }
    }
    symlinkSync(exact, link);
  }
  copyFileSync(resolve(exact, 'Cargo.lock'), resolve(crate, 'Cargo.lock'));
}

// Contract imports only from the app's own folder, so compile layout.contract as the app of a copy
async function compileLayout(app, plan, tool, exec) {
  using stage = mkdtempDisposableSync(resolve(tmpdir(), 'lexy-layout-'));
  for (const file of readdirSync(app).filter(file => file.endsWith('.contract') && file !== 'app.contract')) {
    copyFileSync(resolve(app, file), resolve(stage.path, file));
  }
  copyFileSync(resolve(app, 'app.json'), resolve(stage.path, 'app.json'));
  cpSync(resolve(app, 'assets'), resolve(stage.path, 'assets'), { recursive: true });
  copyFileSync(resolve(crate, 'layout.contract'), resolve(stage.path, 'app.contract'));
  await exec(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', plan], { cwd: stage.path, check: true });
}
