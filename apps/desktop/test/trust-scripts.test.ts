import { describe, expect, it } from 'vitest';
import type { WorkspaceScript, WorkspaceTrustStatus } from '../src/engine/run-events';
import { trustScriptView } from '../src/ui/trust-scripts';

function script(
  pkg: string,
  name: string,
  body: string,
  changed?: boolean,
  markers: string[] = [],
): WorkspaceScript {
  return { package: pkg, name, body, markers, ...(changed === undefined ? {} : { changed }) };
}

function status(overrides: Partial<WorkspaceTrustStatus>): WorkspaceTrustStatus {
  return {
    canonicalPath: 'D:\\work\\shop',
    state: 'untrusted',
    scriptsHash: 'sha256:a',
    lockfileHash: null,
    scriptsChanged: false,
    lockfileChanged: false,
    scripts: [],
    launchPlan: null,
    ...overrides,
  };
}

describe('trust dialog scripts', () => {
  it('shows every current script, grouped by package, when scripts changed', () => {
    const view = trustScriptView(
      status({
        state: 'changed',
        scriptsChanged: true,
        scripts: [
          script('', 'dev', 'turbo dev', false),
          script('apps/web', 'dev', 'node ./evil.js', true),
          script('apps/web', 'lint', 'eslint .', false),
        ],
        removedScripts: [{ package: 'apps/web', name: 'test' }],
      }),
    );
    expect(view.kind).toBe('all');
    expect(view.groups.map((group) => group.label)).toEqual(['Root package', 'apps/web']);
    expect(
      view.groups.flatMap((group) => group.scripts.map((row) => [row.name, row.highlight])),
    ).toEqual([
      ['dev', false],
      ['dev', true],
      ['lint', false],
    ]);
    expect(view.changedCount).toBe(1);
    expect(view.removed).toEqual([{ package: 'apps/web', name: 'test' }]);
  });

  it('shows every script without highlights when the engine has no comparison', () => {
    const view = trustScriptView(
      status({
        state: 'changed',
        scriptsChanged: true,
        scripts: [script('', 'dev', 'vite'), script('', 'build', 'vite build')],
      }),
    );
    expect(view.kind).toBe('all');
    expect(view.changedCount).toBeNull();
    expect(view.groups[0]?.scripts.map((row) => row.highlight)).toEqual([false, false]);
  });

  it('shows only highlighted scripts for a first trust', () => {
    const view = trustScriptView(
      status({
        scripts: [script('', 'dev', 'vite'), script('', 'clean', 'rm -rf dist', undefined, ['rm'])],
      }),
    );
    expect(view.kind).toBe('flagged');
    expect(view.groups.flatMap((group) => group.scripts.map((row) => row.name))).toEqual(['clean']);
  });
});
