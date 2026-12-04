import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type * as Methods from '../src/contract/methods.js';

export function getEngineMethods(methods: Readonly<Record<string, { exposure: Methods.Exposure }>>) {
  return Object.entries(methods)
    .flatMap(([name, { exposure }]) =>
      exposure === 'renderer' || exposure === 'shell-local' ? [{ name, exposure }] : [],
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const entryPoint = process.argv[1];
if (entryPoint && pathToFileURL(entryPoint).href === import.meta.url) {
  // Native Node loads the contract source so --check works before a workspace build.
  const source = new URL('../src/contract/methods.ts', import.meta.url);
  const methodsModule: unknown = await import(source.href);
  const { contract } = methodsModule as typeof Methods;
  const directory = new URL('../../../apps/desktop/src-tauri/generated/', import.meta.url);
  const target = new URL('engine-methods.json', directory);
  const expected = JSON.stringify(getEngineMethods(contract), null, 2) + '\n';

  if (process.argv.includes('--check')) {
    if (!existsSync(target) || readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== expected) {
      console.error('engine-methods.json is stale. Run gen-engine-methods.ts to regenerate it.');
      process.exitCode = 1;
    }
  } else {
    mkdirSync(directory, { recursive: true });
    writeFileSync(target, expected);
  }
}
