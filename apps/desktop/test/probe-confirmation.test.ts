import { PROBE_LOGIN_ATTEMPTS, PROBE_MAX_REQUESTS } from '@verdict/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answerProbeQuestion, startRun } from '../src/app/backend';
import { createDemoBackend } from '../src/dev/demo-backend';
import { DEMO_REUSED_ADMIN } from '../src/dev/demo-probes';
import { ProbeConfirmationCancelledError, createEngineBackend } from '../src/engine/run-backend';
import { createRunStore, installRunStore, runStore } from '../src/engine/run-store';
import allowlist from '../src-tauri/generated/engine-methods.json';

// Probe grants from the desktop are confirmed by the shell's native dialog (SPEC §4.3): the
// renderer reaches them only through shell-local methods, never through an engine method it can
// call directly. Declines stay ordinary engine calls.

const invoke = vi.hoisted(() => vi.fn<(command: string, args: unknown) => Promise<unknown>>());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const ORIGIN = 'http://localhost:5173';
const target = { kind: 'attach' as const, url: `${ORIGIN}/` };

function calls(): { method: string; params: unknown }[] {
  return invoke.mock.calls.map(([, args]) => args as { method: string; params: unknown });
}

beforeEach(() => {
  invoke.mockReset();
  installRunStore(createRunStore());
});

describe('engine backend', () => {
  it('starts a run with probe grants only through the shell confirmation', async () => {
    invoke.mockResolvedValue({ ok: true, runId: '7' });
    const backend = createEngineBackend();
    await backend.startRun(
      { target, mode: 'deep', probeOrigins: [ORIGIN] },
      { probeDeclined: ['http://localhost:4000'] },
    );
    await backend.startRun({ target, mode: 'deep' }, { probeDeclined: [ORIGIN] });
    await backend.startRun({ target, mode: 'quick', probeOrigins: [] });
    expect(calls()).toEqual([
      {
        method: 'shell.run.startWithProbes',
        params: {
          target,
          mode: 'deep',
          probeDeclined: ['http://localhost:4000'],
          probeOrigins: [ORIGIN],
        },
      },
      { method: 'engine.run.start', params: { target, mode: 'deep', probeDeclined: [ORIGIN] } },
      { method: 'engine.run.start', params: { target, mode: 'quick' } },
    ]);
  });

  it('starts nothing when the native confirmation is cancelled', async () => {
    invoke.mockResolvedValue({ ok: false, code: 'not_confirmed', message: 'cancelled' });
    await expect(
      startRun(createEngineBackend(), { target, mode: 'deep', probeOrigins: [ORIGIN] }),
    ).rejects.toBeInstanceOf(ProbeConfirmationCancelledError);
    expect(runStore().getState().current).toBeNull();
  });

  it('authorises through the shell dialog and declines through the engine', async () => {
    const backend = createEngineBackend();
    invoke.mockResolvedValueOnce({ confirmed: true, accepted: true });
    expect(await backend.answerProbeAuthorisation('7', ORIGIN, true)).toBe(true);
    invoke.mockResolvedValueOnce({ accepted: true });
    expect(await backend.answerProbeAuthorisation('7', ORIGIN, false)).toBe(true);
    expect(calls()).toEqual([
      { method: 'shell.probeAuthorisation.confirm', params: { runId: '7', origin: ORIGIN } },
      {
        method: 'engine.run.probeAuthorisation.answer',
        params: { runId: '7', origin: ORIGIN, authorise: false },
      },
    ]);
  });

  it('keeps the question open when the native confirmation is cancelled', async () => {
    invoke.mockResolvedValueOnce({ confirmed: false, accepted: false });
    await expect(
      answerProbeQuestion(createEngineBackend(), '7', ORIGIN, true),
    ).rejects.toBeInstanceOf(ProbeConfirmationCancelledError);
    expect(runStore().getState().probeDecisions['7']).toBeUndefined();
  });
});

describe('demo backend', () => {
  it('simulates the native confirmation for every grant', async () => {
    const asked: [readonly string[], string | null][] = [];
    let confirm = false;
    const backend = createDemoBackend({
      speed: 1000,
      confirmProbes: (origins, runId) => {
        asked.push([origins, runId]);
        return confirm;
      },
    });
    await expect(
      backend.startRun({ target, mode: 'deep', probeOrigins: [ORIGIN] }),
    ).rejects.toBeInstanceOf(ProbeConfirmationCancelledError);
    const start = await backend.startRun({
      target: { kind: 'managed', projectPath: 'D:\\work\\northwind-shop' },
      mode: 'deep',
    });
    if (!start.ok) throw new Error(start.message);
    await expect(
      backend.answerProbeAuthorisation(start.runId, DEMO_REUSED_ADMIN, true),
    ).rejects.toBeInstanceOf(ProbeConfirmationCancelledError);
    // A decline needs no confirmation.
    confirm = true;
    expect(await backend.answerProbeAuthorisation(start.runId, DEMO_REUSED_ADMIN, false)).toBe(
      true,
    );
    expect(asked).toEqual([
      [[ORIGIN], null],
      [[DEMO_REUSED_ADMIN], start.runId],
    ]);
    await backend.cancelRun(start.runId);
  });
});

describe('shell allowlist and dialog', () => {
  const SHELL = import.meta.glob<string>(['../src-tauri/src/probe_confirm.rs'], {
    query: '?raw',
    import: 'default',
    eager: true,
  });

  it('exposes the confirmations as shell-local methods and keeps the grants engine-only', () => {
    expect(allowlist).toEqual(
      expect.arrayContaining([
        { name: 'shell.probeAuthorisation.confirm', exposure: 'shell-local' },
        { name: 'shell.run.startWithProbes', exposure: 'shell-local' },
      ]),
    );
    const names = allowlist.map((entry) => entry.name);
    expect(names).not.toContain('engine.run.startWithProbes');
    expect(names).not.toContain('engine.run.probeAuthorisation.confirm');
  });

  it('discloses the same limits as the contract in the native dialog', () => {
    const source = Object.values(SHELL)[0] ?? '';
    expect(source).toContain(`const LOGIN_ATTEMPTS: u32 = ${String(PROBE_LOGIN_ATTEMPTS)};`);
    expect(source).toContain(`const MAX_REQUESTS: u32 = ${String(PROBE_MAX_REQUESTS)};`);
  });
});
