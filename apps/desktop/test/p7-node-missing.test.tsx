import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { RunRefusedError, canStartRun, startRun } from '../src/app/backend';
import {
  HostToolsPanel,
  LaunchSwitch,
  NodeMissingAlert,
  toolLines,
} from '../src/components/ManagedLaunch';
import { createDemoBackend } from '../src/dev/demo-backend';
import { DEMO_PROJECT_PATH } from '../src/dev/demo-run';
import { createDemoSystemBackend } from '../src/dev/demo-system';
import { createRunStore, installRunStore } from '../src/engine/run-store';

const SOURCES = import.meta.glob<string>(['../src/**/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const source = (name: string): string => {
  const entry = Object.entries(SOURCES).find(([file]) => file.endsWith(name));
  if (entry === undefined) throw new Error(`no source ${name}`);
  return entry[1];
};

beforeEach(() => {
  installRunStore(createRunStore());
});

describe('managed launch without Node.js', () => {
  it('is refused with node_missing; nothing starts and attach mode still runs', async () => {
    const system = createDemoSystemBackend({ node: false });
    const backend = createDemoBackend({ speed: 1000, nodeMissing: () => !system.nodeFound() });
    const managed = startRun(backend, {
      target: { kind: 'managed', projectPath: DEMO_PROJECT_PATH },
      mode: 'quick',
    });
    await expect(managed).rejects.toBeInstanceOf(RunRefusedError);
    await expect(managed).rejects.toMatchObject({ code: 'node_missing' });
    expect(canStartRun()).toBe(true);

    const runId = await startRun(backend, {
      target: { kind: 'attach', url: 'http://localhost:3000' },
      mode: 'quick',
    });
    expect(runId).toMatch(/^\d+$/);
    await backend.cancelRun(runId);

    // Once Node.js is found, managed launch works again (a fresh window: no live run).
    installRunStore(createRunStore());
    system.setNode(true);
    const managedRun = await startRun(backend, {
      target: { kind: 'managed', projectPath: DEMO_PROJECT_PATH },
      mode: 'quick',
    });
    await backend.cancelRun(managedRun);
  });

  it('shows the refusal with attach mode as the primary way on', async () => {
    const system = createDemoSystemBackend({ node: false });
    const status = await system.provisioningStatus();
    const refused = renderToStaticMarkup(
      <NodeMissingAlert
        refused
        projectName="northwind-shop"
        status={status}
        checking={false}
        onUseAttach={() => undefined}
        onCheck={() => undefined}
      />,
    );
    expect(refused).toContain('role="alert"');
    expect(refused).toContain('Managed launch refused: Node.js is not installed');
    expect(refused).toContain('Nothing was started.');
    expect(refused).toMatch(/btn-primary[^>]*data-testid="use-attach-mode"/);
    expect(refused).toContain('not found on PATH outside a project folder');

    const known = renderToStaticMarkup(
      <NodeMissingAlert
        refused={false}
        projectName="northwind-shop"
        status={status}
        checking
        onUseAttach={() => undefined}
        onCheck={() => undefined}
      />,
    );
    expect(known).toContain('Managed launch needs Node.js');
    expect(known).not.toContain('Nothing was started.');
    expect(toolLines(status, true)).toEqual({ node: 'checking…', pm: 'checking…' });
  });

  it('switches the project card to attach with the URL field', () => {
    const attach = renderToStaticMarkup(
      <LaunchSwitch
        attach
        url="http://localhost:3000"
        onManaged={() => undefined}
        onAttach={() => undefined}
        onUrl={() => undefined}
      />,
    );
    expect(attach).toContain('aria-checked="true"');
    expect(attach).toContain('URL of the running app');
    expect(attach).toContain('value="http://localhost:3000"');
    const managed = renderToStaticMarkup(
      <LaunchSwitch
        attach={false}
        url="http://localhost:3000"
        onManaged={() => undefined}
        onAttach={() => undefined}
        onUrl={() => undefined}
      />,
    );
    expect(managed).toContain('needs Node.js');
    expect(managed).not.toContain('URL of the running app');
  });

  it('lists this computer and opens setup for a missing browser', async () => {
    const system = createDemoSystemBackend({ node: false, browser: 'missing' });
    const html = renderToStaticMarkup(
      <HostToolsPanel status={await system.provisioningStatus()} onSetUp={() => undefined} />,
    );
    expect(html).toContain('This computer');
    expect(html).toContain('Not downloaded');
    expect(html).toContain('Set up the browser…');
  });

  it('keeps Run disabled until attach mode, and turns the refusal into the alert', () => {
    const dashboard = source('screens/DashboardScreen.tsx');
    expect(dashboard).toContain('const managedBlocked = nodeMissing && !useAttach;');
    expect(dashboard).toContain('&& !managedBlocked');
    expect(dashboard).toMatch(
      /failure instanceof RunRefusedError\) \|\| failure\.code !== 'node_missing'/,
    );
  });
});
