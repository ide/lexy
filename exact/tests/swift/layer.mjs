// Builds the native host and the app's UIKit code with their tests, as a Mac Catalyst program that needs no simulator, and
// runs it
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { cargo } from '../hostless/layer.mjs';

const folder = import.meta.dirname;
let program;

export async function build(context) {
  const { app, exact, exec, isCovered } = context;
  const swift = await compiler(resolve(folder, isCovered ? 'built/coverage' : 'built'), exec);
  const counted = isCovered ? ['-profile-generate', '-profile-coverage-mapping'] : [];
  const files = path => readdirSync(path).filter(file => file.endsWith('.swift')).map(file => resolve(path, file));
  const runtime = name => resolve(exact, 'modules/apple-runtime', `${name}.swift`);
  const bindings = resolve(swift.out, 'LocalLexyHostBindings.swift');
  await Promise.all([
    writeBindings(bindings, context),
    swift.library('ExactModules', [runtime('ExactModules')], ['-swift-version', '6']),
    swift.library('ExactAppModules', [runtime('ExactAppModules')], ['-swift-version', '5']),
    swift.library('ExactBackgroundAdapter', [resolve(folder, 'Background.swift')], ['-swift-version', '6']),
    swift.library('Device', [resolve(folder, 'Device.swift')], ['-swift-version', '6']),
  ]);
  // The language modes are those of Exact's own build
  await swift.library('LocalLexyHost', [...files(resolve(app, 'modules/lexy-host/ios')), bindings, resolve(folder, 'Delay.swift')], ['-swift-version', '6', '-enable-testing', ...counted]);
  const hatches = ['HatchHost', 'ExactHatchProvider'].map(name => resolve(exact, 'apple/native-views', `${name}.swift`));
  const tests = files(folder).filter(file => !/\/(Background|Device)\.swift$/.test(file));
  program = await swift.program('LexyTests', [...files(resolve(app, 'modules/apple')), ...hatches, ...tests], ['-swift-version', '5', ...counted]);
}

export async function run({ app, exec, isCovered }) {
  const profile = `${program}.profraw`;
  const { code, stdout, stderr } = await exec(program, [], { env: { LEXY_APP: app, LLVM_PROFILE_FILE: profile } });
  const output = stdout + stderr;
  const results = output.matchAll(/^Test Case '-\[LexyTests\.(\w+) (\w+)\]' (?:passed|failed) \(([\d.]+) seconds\)/gm);
  return {
    passed: code === 0,
    // The last test of a program that crashed or was stopped has started and not ended
    output: output.replace(/^Test Case (.*) started\.\n(?=[^]*^Test Case \1 (?:passed|failed))/gm, '').replace(/^Test (Case .* passed|Suite) .*\n/gm, ''),
    tests: Array.from(results, ([, suite, name, time]) => ({ name: `${suite}.${name}`, ms: Number(time) * 1000 })),
    coverage: isCovered ? await coverage(app, profile, exec) : undefined,
  };
}

/** What ran of the app's own Swift. The compiler counts regions, the pieces of code that run together, and not branches. */
async function coverage(app, profile, exec) {
  const data = `${program}.profdata`;
  await exec('xcrun', ['llvm-profdata', 'merge', '-sparse', profile, '-o', data], { check: true });
  const { stdout } = await exec('xcrun', ['llvm-cov', 'export', `-instr-profile=${data}`, program], { check: true });
  const modules = resolve(app, 'modules');
  return JSON.parse(stdout).data[0].files.filter(({ filename }) => filename.startsWith(`${modules}/`)).map(({ filename, segments, summary }) => ({
    file: relative(modules, filename),
    measures: Object.fromEntries(['lines', 'regions', 'functions'].map(name => [name, [summary[name].covered, summary[name].count]])),
    missing: segments.filter(([, , count, hasCount, isEntry, isGap]) => hasCount && isEntry && !isGap && count === 0).map(([line]) => line),
  }));
}

// The hostless crate has Exact's own generator write the types of the native module's contract
async function writeBindings(file, context) {
  writeFileSync(file, await cargo(['run', '--quiet', '--bin', 'bindings', '--', context.app], context));
}

/** Compiles for Mac Catalyst into `out`, and again only what has changed since the last time */
async function compiler(out, exec) {
  mkdirSync(out, { recursive: true });
  const print = async (command, ...args) => (await exec(command, args, { check: true })).stdout.trim();
  const [sdk, developer, version] = await Promise.all([
    print('xcrun', '--sdk', 'macosx', '--show-sdk-path'), print('xcode-select', '-p'), print('xcrun', 'swiftc', '--version'),
  ]);
  const support = resolve(sdk, 'System/iOSSupport');
  const platform = resolve(developer, 'Platforms/MacOSX.platform/Developer');
  const frameworks = resolve(platform, 'Library/Frameworks');
  const shared = [
    '-parse-as-library', '-wmo', '-Onone', '-sdk', sdk, '-target', 'arm64-apple-ios26.0-macabi',
    '-Fsystem', resolve(support, 'System/Library/Frameworks'), '-L', resolve(support, 'usr/lib'), '-I', out, '-L', out,
  ];
  const keys = [];

  async function compile(name, sources, args, product) {
    const digest = createHash('sha256').update(JSON.stringify([version, shared, args, keys]));
    for (const source of sources) {
      digest.update(`${source}\0`).update(readFileSync(source));
    }
    const key = digest.digest('hex');
    const record = resolve(out, `${name}.key`);
    if (!existsSync(product) || !existsSync(record) || readFileSync(record, 'utf8') !== key) {
      await exec('xcrun', ['swiftc', ...shared, ...args, '-module-name', name, ...sources, '-o', product], { cwd: out, check: true });
      writeFileSync(record, key);
    }
    return { key, product };
  }

  return {
    out,
    async library(name, sources, args) {
      const { key } = await compile(name, sources, [...args, '-emit-module', '-emit-library', '-static'], resolve(out, `lib${name}.a`));
      keys.push([name, key]);
      keys.sort();
    },
    async program(name, sources, args) {
      const { product } = await compile(name, sources, [
        ...args, ...keys.map(([library]) => `-l${library}`), '-F', frameworks, '-I', resolve(platform, 'usr/lib'), '-L', resolve(platform, 'usr/lib'),
        ...[frameworks, resolve(platform, 'usr/lib')].flatMap(path => ['-Xlinker', '-rpath', '-Xlinker', path]),
      ], resolve(out, name));
      return product;
    },
  };
}
