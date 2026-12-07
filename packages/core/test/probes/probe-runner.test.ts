import { describe, expect, it } from 'vitest';
import type { ProbeId } from '@verdict/shared';
import { FindingSchema } from '@verdict/shared';
import { createProbeBudget } from '../../src/probes/budget.js';
import { PROBE_ORDER, probeCandidate } from '../../src/probes/limits.js';
import { runProbes } from '../../src/probes/probe-runner.js';
import { probeFindings } from '../../src/probes/to-findings.js';
import {
  ProbeRefusedError,
  type ProbeCheck,
  type ProbeCheckContext,
  type ProbeClients,
  type ProbeHttp,
  type ProbeRunInput,
} from '../../src/probes/types.js';
import { fakeResponse, html, ORIGIN, redactor, surfaceOf } from './checks/fakes.js';

/** Clients whose HTTP handle charges the budget for the probe it was made for. */
function clients(budget: ReturnType<typeof createProbeBudget>, made: ProbeId[]): ProbeClients {
  return {
    forProbe: (probe) => {
      made.push(probe);
      const http: ProbeHttp = {
        get: (url) => {
          budget.debit(probe, 'http');
          return Promise.resolve(fakeResponse(probe, new URL(url), html('ok')));
        },
      };
      return { http, browser: null };
    },
    close: () => Promise.resolve(),
  };
}

function input(
  budget: ReturnType<typeof createProbeBudget>,
  made: ProbeId[],
  logs: string[] = [],
): ProbeRunInput {
  return {
    runId: 'run-1',
    surface: surfaceOf({}),
    scope: {
      origins: [ORIGIN],
      decisions: [],
      hostPins: {},
      has: () => true,
      assertTarget: (url) => new URL(url),
    },
    clients: clients(budget, made),
    budget,
    redactor,
    log: (_level, text) => {
      logs.push(text);
    },
  };
}

/** A check that sends `count` requests, then reports one candidate. */
function sends<P extends Exclude<ProbeId, 'idor'>>(id: P, count: number): ProbeCheck<P> {
  return {
    id,
    run: async (context: ProbeCheckContext<P>) => {
      let last = null;
      for (let index = 0; index < count; index += 1) {
        try {
          last = await context.http.get(`${ORIGIN}/${id}/${String(index)}`);
        } catch (error) {
          if (error instanceof ProbeRefusedError && error.code === 'budget') {
            return { status: 'incomplete', reason: 'budget', candidates: [] };
          }
          throw error;
        }
      }
      if (last === null) return { status: 'completed', candidates: [] };
      return {
        status: 'completed',
        candidates: [
          probeCandidate(id, {
            origin: ORIGIN,
            target: `${ORIGIN}/${id}`,
            title: `${id} title`,
            hypothesis: 'h',
            recommendation: 'r',
            observations: [{ text: context.redact('seen'), exchanges: [0] }],
            exchanges: [last.exchange],
          }),
        ],
      };
    },
  };
}

const quiet = <P extends ProbeId>(id: P): ProbeCheck<P> => ({
  id,
  run: () => Promise.resolve({ status: 'completed', candidates: [] }),
});

const allQuiet = {
  verbose_errors: quiet('verbose_errors'),
  reflected_xss: quiet('reflected_xss'),
  open_redirect: quiet('open_redirect'),
  idor: quiet('idor'),
  auth_bypass: quiet('auth_bypass'),
  rate_limit: quiet('rate_limit'),
};

describe('runProbes', () => {
  it('runs every probe once in PROBE_ORDER with handles bound to it', async () => {
    const budget = createProbeBudget({ timeMs: 60_000 });
    const made: ProbeId[] = [];
    const result = await runProbes(input(budget, made), {
      checks: { ...allQuiet, open_redirect: sends('open_redirect', 2) },
    });
    budget.dispose();
    expect(made).toEqual([...PROBE_ORDER]);
    expect(result.status).toBe('completed');
    expect(result.probes.map((probe) => probe.id)).toEqual([...PROBE_ORDER]);
    expect(result.probes.find((probe) => probe.id === 'open_redirect')?.requests).toBe(2);
    expect(result.requests).toBe(2);
    expect(budget.usedBy('open_redirect')).toBe(2);
  });

  it('honours the requested probes', async () => {
    const budget = createProbeBudget({ timeMs: 60_000 });
    const result = await runProbes(
      { ...input(budget, []), probes: ['rate_limit', 'verbose_errors'] },
      { checks: allQuiet },
    );
    budget.dispose();
    expect(result.probes.map((probe) => probe.id)).toEqual(['verbose_errors', 'rate_limit']);
  });

  it('keeps going after one probe spends its own cap, but the run is incomplete', async () => {
    const budget = createProbeBudget({ timeMs: 60_000, caps: { verbose_errors: 3 } });
    const result = await runProbes(input(budget, []), {
      checks: {
        ...allQuiet,
        verbose_errors: sends('verbose_errors', 10),
        reflected_xss: sends('reflected_xss', 1),
      },
    });
    budget.dispose();
    expect(result).toMatchObject({ status: 'incomplete', reason: 'budget' });
    expect(result.probes[0]).toMatchObject({ status: 'incomplete', reason: 'budget', requests: 3 });
    expect(result.probes[1]).toMatchObject({ status: 'completed', requests: 1 });
    expect(result.probes[1]?.candidates).toHaveLength(1);
  });

  it('marks the remaining probes not_run when the shared cap is spent', async () => {
    const budget = createProbeBudget({ timeMs: 60_000, maxRequests: 4 });
    const result = await runProbes(input(budget, []), {
      checks: { ...allQuiet, verbose_errors: sends('verbose_errors', 4) },
    });
    budget.dispose();
    expect(result).toMatchObject({ status: 'incomplete', reason: 'budget', requests: 4 });
    expect(result.probes[0]).toMatchObject({ status: 'completed', requests: 4 });
    expect(result.probes.slice(1).every((probe) => probe.status === 'not_run')).toBe(true);
    expect(result.probes[1]).toMatchObject({ reason: 'budget', requests: 0 });
  });

  it('stops at a cancel: the running probe keeps nothing new, later ones are not run', async () => {
    const work = new AbortController();
    const budget = createProbeBudget({ timeMs: 60_000, signal: work.signal });
    const cancelled = new Error('cancelled');
    cancelled.name = 'RunCancelled';
    const result = await runProbes(input(budget, []), {
      checks: {
        ...allQuiet,
        reflected_xss: {
          id: 'reflected_xss',
          run: async (context) => {
            await context.http.get(`${ORIGIN}/a`);
            work.abort(cancelled);
            await context.http.get(`${ORIGIN}/b`);
            return { status: 'completed', candidates: [] };
          },
        },
      },
    });
    budget.dispose();
    expect(result).toMatchObject({ status: 'incomplete', reason: 'cancelled', requests: 1 });
    expect(result.probes[1]).toMatchObject({ status: 'incomplete', reason: 'cancelled' });
    expect(result.probes.slice(2).map((probe) => probe.status)).toEqual([
      'not_run',
      'not_run',
      'not_run',
      'not_run',
    ]);
  });

  it('marks every probe not_run with deadline when PROBING has no time left', async () => {
    const budget = createProbeBudget({ timeMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await runProbes(input(budget, []), { checks: allQuiet });
    budget.dispose();
    expect(result).toMatchObject({ status: 'incomplete', reason: 'deadline', requests: 0 });
    expect(result.probes.every((probe) => probe.status === 'not_run')).toBe(true);
  });

  it('survives a defective check and logs only redacted text', async () => {
    const budget = createProbeBudget({ timeMs: 60_000 });
    const logs: string[] = [];
    const result = await runProbes(input(budget, [], logs), {
      checks: {
        ...allQuiet,
        idor: { id: 'idor', run: () => Promise.reject(new TypeError('boom')) },
      },
    });
    budget.dispose();
    // Its targets were not covered: incomplete without a stop reason, the others unaffected.
    const idor = result.probes.find((probe) => probe.id === 'idor');
    expect(idor).toMatchObject({ status: 'incomplete', candidates: [] });
    expect(idor !== undefined && 'reason' in idor).toBe(false);
    expect(result.probes.filter((probe) => probe.status === 'completed')).toHaveLength(5);
    expect(logs.some((line) => line.includes('probe idor failed (TypeError)'))).toBe(true);
  });
});

describe('probe findings', () => {
  it('turns candidates into security probe findings citing their exchanges', async () => {
    const budget = createProbeBudget({ timeMs: 60_000 });
    const result = await runProbes(input(budget, []), {
      checks: { ...allQuiet, open_redirect: sends('open_redirect', 1) },
    });
    budget.dispose();
    const [record] = probeFindings(result, { runId: 'run-1', redactor });
    expect(record).toBeDefined();
    if (record === undefined) return;
    const { draft, exchanges } = record;
    expect(draft.finding).toMatchObject({
      source: 'probe',
      category: 'security',
      ruleId: 'probe.redirect.open',
      target: `${ORIGIN}/open_redirect`,
      groupKey: `probe:probe.redirect.open:${ORIGIN}/open_redirect`,
      verification: 'deterministic',
      confidence: 0.95,
    });
    expect(draft.location).toBe(`${ORIGIN}/open_redirect`);
    expect(exchanges).toHaveLength(1);
    expect(draft.observations).toEqual([{ text: 'seen', exchanges: [0] }]);
    // With the host's evidence ids it is a valid finding.
    const finding = FindingSchema.parse({
      ...draft.finding,
      observations: draft.observations.map((observation) => ({
        text: observation.text,
        evidenceIds: observation.exchanges.map((index) => `evidence-${String(index)}`),
      })),
    });
    expect(finding.source).toBe('probe');
  });

  it('masks secret path segments in the target and keeps the IDOR template', async () => {
    const { createRedactor } = await import('../../src/security/redactor.js');
    const { idorCandidate } = await import('../../src/probes/limits.js');
    const { probeFinding } = await import('../../src/probes/to-findings.js');
    const secret = 'tok-9f8e7d6c5b4a39281706';
    const secretRedactor = createRedactor({ dynamicSecrets: [secret] });
    const exchange = fakeResponse('idor', new URL(`${ORIGIN}/x`), html('ok')).exchange;
    const candidate = idorCandidate(
      {
        origin: ORIGIN,
        target: `${ORIGIN}/share/${secret}/orders/{id}`,
        title: 't',
        hypothesis: 'h',
        recommendation: 'r',
        observations: [{ text: exchange.url, exchanges: [0] }],
        exchanges: [exchange],
      },
      false,
    );
    const { draft } = probeFinding(candidate, { runId: 'r', redactor: secretRedactor });
    expect(draft.finding.target).not.toContain(secret);
    expect(draft.finding.target).toMatch(
      /^http:\/\/127\.0\.0\.1:3400\/share\/\[REDACTED:[0-9a-f]+\]\/orders\/\{id\}$/,
    );
    expect(draft.finding).toMatchObject({ verification: 'unverified', confidence: 0.6 });
  });
});
