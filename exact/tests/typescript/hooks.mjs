// Lets Node load the app's TypeScript and its tests as Bun does: without extensions in imports, with the app's native module,
// and with Bun's test functions over Node's
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import * as nodeTest from 'node:test';
import { fileURLToPath } from 'node:url';

const mocks = new Map([
  ['bun:test', { ...nodeTest, mock: { module: (name, make) => { mocks.set(name, make()); } } }],
]);
globalThis.mockedModules = mocks;

registerHooks({
  resolve(specifier, context, next) {
    if (mocks.has(specifier)) {
      const names = Object.keys(mocks.get(specifier)).filter(name => name !== 'default');
      const source = `export const { ${names.join(', ')} } = globalThis.mockedModules.get('${specifier}');`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (specifier === 'local/lexy-host') {
      return { url: new URL('../../lexy/modules/lexy-host/web/index.mjs', import.meta.url).href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && !/\.\w+$/.test(specifier)) {
      const url = [`${specifier}.ts`, `${specifier}/index.ts`].map(path => new URL(path, context.parentURL)).find(url => existsSync(fileURLToPath(url)));
      return { url: url.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
