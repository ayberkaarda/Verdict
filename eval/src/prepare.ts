import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface FixtureSpec {
  readonly name: string;
  /** Files that exist once the fixture is installed and built. */
  readonly builtMarkers: readonly string[];
}

export const FIXTURES: readonly FixtureSpec[] = [
  { name: 'next-app', builtMarkers: ['node_modules', '.next/BUILD_ID'] },
  {
    name: 'vite-express',
    builtMarkers: ['node_modules', 'web/dist/index.html', 'api/dist/server.js'],
  },
];

function pnpm(args: readonly string[], cwd: string): void {
  // A shell is needed on Windows, where pnpm is a .cmd shim; the arguments are fixed literals.
  const result = spawnSync(['pnpm', ...args].join(' '), {
    cwd,
    shell: true,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.status !== 0) {
    throw new Error(`pnpm ${args.join(' ')} failed in ${cwd} (exit ${String(result.status)})`);
  }
}

/** Installs and builds a fixture unless its build markers already exist (idempotent). */
export function prepareFixture(root: string, spec: FixtureSpec): boolean {
  const dir = join(root, 'fixtures', spec.name);
  if (spec.builtMarkers.every((marker) => existsSync(join(dir, marker)))) return false;
  // A fixture with its own pnpm workspace must install through it; --ignore-workspace would skip its packages.
  const ownWorkspace = existsSync(join(dir, 'pnpm-workspace.yaml'));
  pnpm(
    ownWorkspace
      ? ['install', '--frozen-lockfile']
      : ['install', '--ignore-workspace', '--frozen-lockfile'],
    dir,
  );
  pnpm(['build'], dir);
  return true;
}
