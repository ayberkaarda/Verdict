import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LaunchPlanInput } from '../../src/process/index.js';
import type { LaunchPlan } from '../../src/project/types.js';
import { isListening } from './helpers.js';
import { devService, supported, useLauncherWorkspace } from './launcher-harness.js';

// The project module's LaunchPlan must be consumable by the launcher as-is.
export const planFromProject = (plan: LaunchPlan): LaunchPlanInput => plan;

const { base, harness, startExternal } = useLauncherWorkspace();

describe.runIf(supported)('AppLauncher', () => {
  it('fails a service that never listens, or exits, without blocking the others', async () => {
    const { launcher } = await harness({ timeoutMs: 4000 });
    const result = await launcher.launch({
      services: [devService('idle'), devService('crash'), devService('web')],
    });
    const byName = new Map(result.services.map((service) => [service.name, service]));
    expect(byName.get('idle')?.status).toBe('failed');
    expect(byName.get('idle')?.error).toMatch(/did not become ready within 4 s/);
    expect(byName.get('crash')?.status).toBe('failed');
    expect(byName.get('crash')?.error).toMatch(/exited with code 3/);
    expect(byName.get('crash')?.output.tail(5, 'stderr').map((entry) => entry.line)).toContain('boom');
    expect(byName.get('web')?.status).toBe('up');
    const report = await launcher.teardown();
    expect(report.survivors).toEqual([]);
  }, 60_000);

  it('reuses an identified running server and never stops it', async () => {
    const external = await startExternal(path.join(base(), 'ws', 'web', 'server.mjs'));
    const { launcher, asked } = await harness();
    const result = await launcher.launch({ services: [devService('web', external.port)] });
    expect(result.services[0]).toMatchObject({ status: 'reused', reuse: 'identified' });
    expect(result.services[0]?.pid).toBe(external.child.pid);
    expect(asked).toEqual([]);

    const report = await launcher.teardown();
    expect(report.signalled).toEqual([]);
    expect(external.child.exitCode).toBeNull();
    expect(await isListening(external.port)).toBe(true);
  }, 60_000);

  it('does not reuse an unidentified listener without confirmation', async () => {
    const external = await startExternal(path.join(base(), 'elsewhere', 'server.mjs'));

    const declined = await harness({ approve: false });
    const refused = await declined.launcher.launch({ services: [devService('web', external.port)] });
    expect(refused.services[0]?.status).toBe('failed');
    expect(refused.services[0]?.error).toMatch(/cannot identify/);
    expect(refused.services[0]?.command).toBeUndefined();
    expect(declined.asked).toEqual([
      { kind: 'reuse-listener', service: 'web', port: external.port, pid: external.child.pid },
    ]);
    await declined.launcher.teardown();

    const approved = await harness({ approve: true });
    const reused = await approved.launcher.launch({ services: [devService('web', external.port)] });
    expect(reused.services[0]).toMatchObject({ status: 'reused', reuse: 'confirmed' });
    const report = await approved.launcher.teardown();
    expect(report.signalled).toEqual([]);
    expect(external.child.exitCode).toBeNull();
    expect(await isListening(external.port)).toBe(true);
  }, 60_000);
});
