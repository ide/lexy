// Finds out which actions of app.contract the tests run, and which of their branches. Exact cannot tell, so `test --coverage`
// runs them on a copy of the app that notes each as it runs.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

let copy;

/** The copy, which the layers that run the compiled app share: its folder and what it notes */
export function notingCopy(context) {
  copy ??= makeCopy(context);
  return copy;
}

/** What share of the actions and branches ran, from the notes that the layers have taken */
export async function coverage(context, notes) {
  const { blocks } = await notingCopy(context);
  const ran = blocks.map((_, i) => notes.some(note => note[i] === '1'));
  const measure = kind => [blocks.filter((block, i) => block.kind === kind && ran[i]).length, blocks.filter(block => block.kind === kind).length];
  return [{
    file: 'app.contract',
    measures: { actions: measure('action'), branches: measure('branch') },
    missing: blocks.filter((_, i) => !ran[i]).map(({ line, isImplied }) => (isImplied ? `${line}-else` : line)),
  }];
}

async function makeCopy({ app, tool, exec }) {
  const folder = resolve(import.meta.dirname, 'built');
  mkdirSync(folder, { recursive: true });
  const isSource = path => !/^(dist|node_modules|\.exact|\..*\.lock|app\.(plan.*|bundle.*))$/.test(basename(path));
  cpSync(app, folder, { recursive: true, filter: isSource });
  const { text, blocks } = annotate(readFileSync(resolve(app, 'app.contract'), 'utf8'));
  writeFileSync(resolve(folder, 'app.contract'), text);
  const manifest = JSON.parse(readFileSync(resolve(app, 'app.json'), 'utf8'));
  writeFileSync(resolve(folder, 'app.json'), JSON.stringify({ ...manifest, data: [...manifest.data, 'ran'] }));
  await exec(tool('contract'), ['build', 'app.contract', '--target', 'ios', '--errors-only', '-o', 'app.plan'], { cwd: folder, check: true });
  return { folder, blocks };
}

/**
 * Has each action, each handler of a failure and each branch in them set a state of its own. `ran` puts these together, for
 * the Contract tests to expect and the hostless ones to read from the root's hatch. An `if` without an `else` gets one, as
 * its condition can fail too.
 */
function annotate(source) {
  const lines = [];
  const blocks = [];
  // Where the line after the last statement goes
  let end = 0;
  let action = Infinity;
  const open = [];
  const note = (kind, line, indent, isImplied = false) => {
    lines.splice(end, 0, `${' '.repeat(indent)}ran${blocks.length} = true`);
    blocks.push({ kind, line, isImplied });
    end++;
  };
  for (const [i, text] of source.split('\n').entries()) {
    const indent = text.search(/[^ ]/);
    if (indent < 0 || text.startsWith('//', indent)) {
      lines.push(text);
      continue;
    }
    const isArm = /^ *(elif .*|else):$/.test(text);
    while (open.length > 0 && (indent < open.at(-1).indent || indent === open.at(-1).indent && !isArm)) {
      const { indent, line, hasElse } = open.pop();
      if (!hasElse) {
        lines.splice(end, 0, `${' '.repeat(indent)}else:`);
        end++;
        note('branch', line, indent + 2, true);
      }
    }
    if (indent <= action) {
      action = Infinity;
    }
    lines.push(text);
    end = lines.length;
    if (action === Infinity) {
      if (/^ *action \w.*:$|\bon failed\(\w+\):$/.test(text)) {
        action = indent;
        note('action', i + 1, indent + 2);
      }
    } else if (isArm) {
      open.at(-1).hasElse ||= /^ *else:$/.test(text);
      note('branch', i + 1, indent + 2);
    } else if (/^ *if .*:$/.test(text)) {
      open.push({ indent, line: i + 1, hasElse: false });
      note('branch', i + 1, indent + 2);
    }
  }
  const root = lines.findIndex(line => /^component \w+:$/.test(line));
  const states = blocks.map((_, i) => `  state ran${i} = false`);
  lines.splice(root + 1, 0, ...states, `  derive ran = [${blocks.map((_, i) => `ran${i} ? "1" : "0"`).join(', ')}].join("")`);
  return { text: lines.join('\n').replace(' hatch="root" ', ' hatch="root" data-ran=ran '), blocks };
}
