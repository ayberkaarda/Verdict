import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAuditRows } from '../src/components/AuditConsentsPanel';
import { SecuritySummaryStrip } from '../src/components/SecuritySummaryStrip';
import { createDemoAudit } from '../src/dev/demo-audit';
import { createDemoBackend } from '../src/dev/demo-backend';
import { DEMO_PROJECT_PATH, demoRunEvents, replayDemoRun } from '../src/dev/demo-run';
import { DEMO_SECURITY_FINDINGS } from '../src/dev/demo-security';
import { useAuditConsent } from '../src/engine/audit-store';
import type { AuditStatus } from '../src/engine/audit-types';
import type { RunBackend } from '../src/engine/run-backend';
import {
  auditBlockState,
  filterRows,
  partialSecurity,
  resolveSelection,
  securityPenalty,
  securityRows,
  securityState,
} from '../src/ui/security';

const T0 = 1_700_000_000_000;

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  useAuditConsent.setState({ prompt: null, open: false, version: 0, askedRuns: [] });
});

describe('consent replies are bound to their request', () => {
  const audit = createDemoAudit({ isTrusted: () => true, now: T0, empty: true });

  it('ignores a late status reply for a dialog that was replaced', async () => {
    const first = deferred<AuditStatus>();
    const backend = {
      auditStatus: (path: string) =>
        path === 'A' ? first.promise : Promise.resolve(audit.status(DEMO_PROJECT_PATH)),
    } as unknown as RunBackend;
    const askA = useAuditConsent.getState().ask(backend, 'A', 'a');
    await useAuditConsent.getState().ask(backend, DEMO_PROJECT_PATH, 'northwind-shop');
    first.resolve({ ...audit.status(DEMO_PROJECT_PATH), canonicalPath: 'A-canonical' });
    await askA;
    expect(useAuditConsent.getState().prompt?.path).toBe(DEMO_PROJECT_PATH);
    expect(useAuditConsent.getState().prompt?.status?.canonicalPath).toBe(DEMO_PROJECT_PATH);
  });

  it('does not let a late grant close or change a newer dialog, and only Allows the rendered one', async () => {
    const grant = deferred<AuditStatus>();
    const calls: string[] = [];
    const backend = {
      auditStatus: (path: string) =>
        Promise.resolve({ ...audit.status(DEMO_PROJECT_PATH), canonicalPath: path }),
      grantAudit: (path: string) => {
        calls.push(path);
        return grant.promise;
      },
    } as unknown as RunBackend;
    const store = useAuditConsent.getState;
    await store().ask(backend, 'A', 'a');
    const a = store().prompt?.requestId ?? -1;
    const allowing = store().allow(backend, a);
    store().close();
    await store().ask(backend, 'B', 'b');
    const b = store().prompt?.requestId ?? -1;
    grant.resolve({ ...audit.status(DEMO_PROJECT_PATH), consented: true });
    await allowing;
    expect(store().open).toBe(true);
    expect(store().prompt).toMatchObject({ requestId: b, path: 'B', busy: false });
    // An Allow for the closed dialog A does nothing.
    await store().allow(backend, a);
    expect(calls).toEqual(['A']);
  });

  it('sends the selected folder and the displayed canonical folder separately', async () => {
    const seen: [string, string][] = [];
    const backend = {
      auditStatus: () =>
        Promise.resolve({ ...audit.status(DEMO_PROJECT_PATH), canonicalPath: 'C:\\real' }),
      grantAudit: (path: string, shown: AuditStatus) => {
        seen.push([path, shown.canonicalPath]);
        return Promise.resolve({ ...shown, consented: true });
      },
    } as unknown as RunBackend;
    await useAuditConsent.getState().ask(backend, 'C:\\link', 'link');
    await useAuditConsent
      .getState()
      .allow(backend, useAuditConsent.getState().prompt?.requestId ?? -1);
    expect(seen).toEqual([['C:\\link', 'C:\\real']]);
  });
});

describe('Settings keeps stored consents revocable', () => {
  it('keeps the consent of a folder whose status cannot be read', async () => {
    const backend = {
      ...createDemoBackend(),
      listAuditConsents: () =>
        Promise.resolve([
          {
            projectPath: 'D:\\gone\\shop',
            registryOrigin: 'https://registry.npmjs.org',
            packageManager: 'pnpm' as const,
            grantedAt: T0,
          },
        ]),
      auditStatus: () => Promise.reject(new Error('folder not found')),
    } as RunBackend;
    const rows = await loadAuditRows(backend, []);
    expect(rows).toEqual([
      {
        path: 'D:\\gone\\shop',
        name: 'shop',
        consent: expect.objectContaining({ projectPath: 'D:\\gone\\shop' }) as unknown,
        status: null,
        error: 'folder not found',
      },
    ]);
  });
});

describe('security section selection and partial scores', () => {
  const run = () =>
    replayDemoRun(
      { runId: '40', startedAt: T0, mode: 'standard' },
      demoRunEvents({ startedAt: T0, mode: 'standard', scanner: { audit: 'no_consent' } }),
    );

  it('never keeps a hidden finding selected and hides rejected findings by default', () => {
    const rows = securityRows([], DEMO_SECURITY_FINDINGS, run().score);
    const open = filterRows(rows, { severity: 'all', state: 'open', query: '' });
    expect(open.some((row) => row.verification === 'llm_rejected')).toBe(false);
    const low = filterRows(rows, { severity: 'low', state: 'open', query: '' });
    expect(resolveSelection(low, 'sec-stripe-key')?.severity).toBe('low');
    expect(
      resolveSelection(
        filterRows(rows, { severity: 'all', state: 'open', query: 'zzz' }),
        'sec-stripe-key',
      ),
    ).toBeNull();
  });

  it('labels the summary strip partial and never shows a clean score without saying so', () => {
    const scored = run();
    const partial = partialSecurity(scored.score);
    expect(partial).not.toBeNull();
    const html = renderToStaticMarkup(
      <SecuritySummaryStrip
        state={securityState(scored, T0, null)}
        penalty={securityPenalty(scored.score)}
        counted={scored.score?.breakdown?.security?.counted.length ?? null}
        partial={partial}
        counts={null}
        unverifiedNote={null}
        scanner={scored.summary?.scanner}
        scanMs={null}
        audit={auditBlockState(scored.summary?.scanner, { mode: 'standard', attach: false })}
      />,
    );
    expect(html).toContain('Partial');
    expect(html).toContain('could not be verified');
    expect(html).toContain('3 skipped');
    expect(html).not.toContain('crawl response');
  });
});
