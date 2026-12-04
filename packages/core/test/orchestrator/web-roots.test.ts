// The directories each HTML-serving origin of a run serves at its root, so URL-relative source-map
// sources of its bundles can be placed in the workspace.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LaunchPlan } from '../../src/project/types.js';
import { webRootsFor } from '../../src/orchestrator/web-roots.js';

const ROOT = join('/', 'work', 'app');

const plan: LaunchPlan = {
  kind: 'multi',
  entryService: 'web',
  services: [
    {
      name: 'web',
      cwd: join(ROOT, 'web'),
      command: { pm: 'pnpm', verb: 'run', script: 'dev' },
      healthPath: '/',
      servesHtml: true,
    },
    {
      name: 'api',
      cwd: join(ROOT, 'api'),
      command: { pm: 'pnpm', verb: 'run', script: 'dev' },
      healthPath: '/api/health',
      servesHtml: false,
    },
  ],
};

describe('webRootsFor', () => {
  it('maps each started HTML service origin to its build output and its own directory', () => {
    const roots = webRootsFor({
      plan,
      origins: new Map([
        ['web', 'http://localhost:5173'],
        ['api', 'http://localhost:3001'],
      ]),
      workspaceRoot: ROOT,
    });
    expect(roots).toEqual([
      { origin: 'http://localhost:5173', directory: join(ROOT, 'web', 'dist') },
      { origin: 'http://localhost:5173', directory: join(ROOT, 'web', 'build') },
      { origin: 'http://localhost:5173', directory: join(ROOT, 'web', 'out') },
      { origin: 'http://localhost:5173', directory: join(ROOT, 'web') },
    ]);
  });

  it('skips a service that did not start', () => {
    expect(webRootsFor({ plan, origins: new Map([['web', null]]), workspaceRoot: ROOT })).toEqual(
      [],
    );
  });

  it('maps an attached origin to the workspace root', () => {
    const roots = webRootsFor({
      plan: null,
      origins: new Map(),
      workspaceRoot: ROOT,
      attachOrigin: 'http://127.0.0.1:4000',
    });
    expect(roots.map((root) => root.directory)).toEqual([
      join(ROOT, 'dist'),
      join(ROOT, 'build'),
      join(ROOT, 'out'),
      ROOT,
    ]);
    expect(new Set(roots.map((root) => root.origin))).toEqual(new Set(['http://127.0.0.1:4000']));
  });

  it('has no roots without a workspace', () => {
    expect(
      webRootsFor({
        plan,
        origins: new Map([['web', 'http://localhost:5173']]),
        workspaceRoot: undefined,
      }),
    ).toEqual([]);
  });
});
