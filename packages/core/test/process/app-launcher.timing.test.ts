// Phase 1 acceptance timings (PHASES Phase 1): teardown and cancel finish within 2 s. Timing tests
// run in their own single-worker Vitest project (`pnpm test:timing`), away from unrelated load.

import { describe, expect, it } from 'vitest';
import { isListening, waitFor } from './helpers.js';
import { devService, supported, useLauncherWorkspace } from './launcher-harness.js';

const { harness } = useLauncherWorkspace();

describe.runIf(supported)('AppLauncher timing', () => {
  it('starts two services in parallel, verifies their ports and tears them down', async () => {
    const { launcher, events, output } = await harness();
    const result = await launcher.launch({ services: [devService('web'), devService('api')] });

    for (const service of result.services) {
      expect(service.status, `${service.name}: ${String(service.error)}`).toBe('up');
      expect(service.origin).toBe(`http://localhost:${String(service.port)}`);
    }
    const [web, api] = result.services;
    expect(web?.port).not.toBe(api?.port);
    expect(events.filter((event) => event.status === 'up').map((event) => event.service).sort()).toEqual([
      'api',
      'web',
    ]);

    // Output is redacted before it is buffered or emitted, and the launch env is applied.
    const lines = web?.output.lines().map((entry) => entry.line) ?? [];
    // The built-in streaming patterns mask it before the caller's line redactor runs.
    expect(lines).toContain('token=[REDACTED:key-value]');
    expect(lines).toContain('env BROWSER=none FORCE_COLOR=0');
    expect(lines.some((line) => /NODE_OPTIONS=.*--enable-source-maps/.test(line))).toBe(true);
    expect(output.some(({ line }) => line.line.includes('SECRET-VALUE'))).toBe(false);

    const ports = result.services.map((service) => service.port ?? 0);
    const report = await launcher.teardown();
    expect(report.survivors).toEqual([]);
    expect(report.busyPorts).toEqual([]);
    for (const port of ports) expect(await isListening(port)).toBe(false);
    expect(report.durationMs).toBeLessThanOrEqual(2000);
  }, 60_000);

  it('stops waiting on cancel and tears the started tree down within 2 s', async () => {
    const { launcher } = await harness();
    const controller = new AbortController();
    const pending = launcher.launch({ services: [devService('idle')] }, controller.signal);
    await waitFor(() => (launcher.tracker.owned().length > 1 ? true : undefined), 10_000, 'the tree');
    const cancelledAt = Date.now();
    controller.abort();
    const result = await pending;
    const report = await launcher.teardown();
    expect(result.services[0]).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(report.survivors).toEqual([]);
    expect(Date.now() - cancelledAt).toBeLessThanOrEqual(2000);
  }, 60_000);
});
