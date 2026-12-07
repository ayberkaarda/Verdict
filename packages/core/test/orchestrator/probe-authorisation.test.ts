// Probe authorisation through the engine (SPEC §4.3, §4.6): grants never arrive through a
// renderer method. `engine.run.start` refuses `probeOrigins` and the renderer's answer can only
// decline; `probeOrigins` on the engine-only `engine.run.startWithProbes` must be loopback
// origins (anything else refuses the run with `invalid_target`), and with
// `probeAuthorisation: 'answer'` a run carries the question on a `log` event and takes exactly one
// answer (a decline, or the engine-only `engine.run.probeAuthorisation.confirm`) for the exact run
// and origin. Unknown, malformed, repeated or late answers are not accepted; the run's end settles
// an open question as declined. `probeDeclined` records an origin declined without asking.
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import {
  contract,
  dispatchRequest,
  type ProbeAuthorisationRequest,
  type RunEvent,
  type RunSummary,
} from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listConsentHistory } from '../../src/consent-history/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { runs } from '../../src/db/schema.js';
import { createEngineHandlers, type EngineRunOptions } from '../../src/engine/handlers.js';
import {
  normaliseProbeOrigin,
  ProbeOriginError,
  type ProbeStageFactory,
} from '../../src/orchestrator/probe-run.js';
import type { ScannerStage } from '../../src/scanner/types.js';
import type { ProbeRunInput, ProbeScopeController } from '../../src/probes/types.js';
import { fakeBrowser, fakePage, fakeStages, makeDataDir, makeProject, memoryDb } from './fakes.js';

const ATTACHED = 'http://127.0.0.1:3999';

const QUIET_SCANNER: ScannerStage = {
  sast: () =>
    Promise.resolve({
      status: 'completed',
      filesScanned: 1,
      filesSkipped: 0,
      candidates: [],
      aborted: false,
    }),
  audit: () =>
    Promise.resolve({ status: 'not_run', reason: 'no_consent', advisories: [], candidates: [] }),
};

/** A probe stage that keeps managed and authorised origins and sends nothing. */
function fakeProbes(): { factory: ProbeStageFactory; runs: ProbeRunInput[] } {
  const runs: ProbeRunInput[] = [];
  const factory: ProbeStageFactory = () => ({
    createScope(input): ProbeScopeController {
      const origins = input.runOrigins.filter(
        (origin) => input.managedOrigins.includes(origin) || input.authorisedOrigins.has(origin),
      );
      return {
        origins,
        decisions: [],
        hostPins: {},
        has: (url) => origins.includes(new URL(url).origin),
        assertTarget: (url) => new URL(url),
        allowPost: () => undefined,
      };
    },
    createClients: () => ({
      forProbe: () => ({
        http: { get: () => Promise.reject(new Error('no traffic')) },
        browser: null,
      }),
      close: () => Promise.resolve(),
    }),
    run: (input) => {
      runs.push(input);
      return Promise.resolve({ status: 'completed', probes: [], requests: 0 });
    },
  });
  return { factory, runs };
}

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(() => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

function setup(
  options: Partial<EngineRunOptions>,
  onEvent: (event: RunEvent, runId: string) => void = () => undefined,
  origin = ATTACHED,
) {
  const probes = fakeProbes();
  let finished: ((summary: RunSummary) => void) | undefined;
  const done = new Promise<RunSummary>((resolve) => {
    finished = resolve;
  });
  const { stage: browser } = fakeBrowser({ pages: [fakePage(`${origin}/`)] });
  const handlers = createEngineHandlers({
    db,
    runs: {
      dataDir: data.dir,
      stages: {
        ...fakeStages(browser).stages,
        scanner: QUIET_SCANNER,
        probes: probes.factory,
        // `*.localhost` names resolve to loopback and are pinned by the run.
        resolveHost: () => Promise.resolve(['127.0.0.1']),
      },
      phaseBudgets: { reportMs: 500 },
      ...options,
      onEvent: (event, _seq, runId) => {
        onEvent(event, runId);
        if (event.type === 'run_finished') finished?.(event.summary);
      },
    },
  });
  return { handlers, done, probes };
}

const target = { kind: 'attach' as const, url: `${ATTACHED}/` };

describe('normaliseProbeOrigin', () => {
  it.each([
    ['http://127.0.0.1:3000', 'http://127.0.0.1:3000'],
    ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000'],
    ['HTTP://LOCALHOST:3000', 'http://localhost:3000'],
    ['http://localhost:80', 'http://localhost'],
    ['https://localhost:443/', 'https://localhost'],
    ['http://[0:0:0:0:0:0:0:1]:8080', 'http://[::1]:8080'],
    ['http://127.1:5000', 'http://127.0.0.1:5000'],
  ])('canonicalises %s', (input, expected) => {
    expect(normaliseProbeOrigin(input)).toBe(expected);
  });

  it('accepts a *.localhost name; the run decides it against its pins', () => {
    expect(normaliseProbeOrigin('http://App.localhost:3000/')).toBe('http://app.localhost:3000');
  });

  it('keeps distinct ports distinct', () => {
    expect(normaliseProbeOrigin('http://127.0.0.1:3000')).not.toBe(
      normaliseProbeOrigin('http://127.0.0.1:3001'),
    );
  });

  it.each([
    'http://10.0.0.7:3000',
    'http://example.test',
    'http://0.0.0.0:3000',
    'http://[::]:3000',
    'http://user:pw@127.0.0.1:3000',
    'http://127.0.0.1:3000/admin',
    'http://127.0.0.1:3000?x=1',
    'http://127.0.0.1:3000#top',
    'http://127.0.0.1:3000\\@evil.test',
    'ftp://127.0.0.1',
    'file:///etc/passwd',
    ' http://127.0.0.1:3000',
    '127.0.0.1:3000',
  ])('refuses %s', (input) => {
    expect(() => normaliseProbeOrigin(input)).toThrow(ProbeOriginError);
  });

  it('never echoes credentials in its message', () => {
    expect(() => normaliseProbeOrigin('http://user:hunter2@127.0.0.1:3000')).toThrow(
      /^(?!.*hunter2)/,
    );
  });
});

describe('shared probe origin cases (engine and desktop shell)', () => {
  const { cases } = JSON.parse(
    readFileSync(
      new URL('../../../shared/test/fixtures/probe-origin-cases.json', import.meta.url),
      'utf8',
    ),
  ) as { cases: { input: string; canonical: string | null }[] };

  it.each(cases)('reads $input as $canonical', ({ input, canonical }) => {
    if (canonical === null) expect(() => normaliseProbeOrigin(input)).toThrow(ProbeOriginError);
    else expect(normaliseProbeOrigin(input)).toBe(canonical);
  });
});

describe('engine probe authorisation', () => {
  it.each(['http://10.0.0.7:3000', 'http://127.0.0.1:3000/x', 'http://a:b@127.0.0.1:1'])(
    'refuses a run whose probeOrigins include %s',
    async (origin) => {
      const { handlers } = setup({});
      const result = await handlers['engine.run.startWithProbes']({
        target,
        mode: 'deep',
        probeOrigins: [origin],
      });
      expect(result).toMatchObject({ ok: false, code: 'invalid_target' });
      expect(db.db.select().from(runs).all()).toEqual([]);
    },
  );

  it('forwards valid probeOrigins as pre-authorisations', async () => {
    const asked: ProbeAuthorisationRequest[] = [];
    const { handlers, done, probes } = setup({
      probeAuthorisation: (question) => {
        asked.push(question);
        return Promise.resolve(false);
      },
    });
    const result = await handlers['engine.run.startWithProbes']({
      target,
      mode: 'deep',
      probeOrigins: [`${ATTACHED}/`],
    });
    expect(result.ok).toBe(true);
    const summary = await done;
    expect(asked).toEqual([]);
    expect(probes.runs[0]?.scope.origins).toEqual([ATTACHED]);
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: ATTACHED, status: 'pre_authorised' },
    ]);
  });

  it('accepts one answer for the pending question and refuses the rest', async () => {
    const answers: Promise<{ accepted: boolean }>[] = [];
    const { handlers, done, probes } = setup({ probeAuthorisation: 'answer' }, (event, runId) => {
      const request = event.type === 'log' ? event.probeAuthorisation : undefined;
      if (request === undefined) return;
      const answer = (origin: string, authorise: boolean, id = runId) =>
        authorise
          ? handlers['engine.run.probeAuthorisation.confirm']({ runId: id, origin })
          : handlers['engine.run.probeAuthorisation.answer']({
              runId: id,
              origin,
              authorise: false,
            });
      answers.push(
        answer(request.origin, true, '00000000-0000-4000-8000-000000000000'),
        answer('http://127.0.0.1:4000', true),
        answer('not an origin', true),
        answer(`${request.origin}/`, true),
        answer(request.origin, false),
      );
    });
    const result = await handlers['engine.run.start']({ target, mode: 'deep' });
    expect(result.ok).toBe(true);
    const summary = await done;
    const accepted = (await Promise.all(answers)).map((answer) => answer.accepted);
    // Unknown run, other origin, malformed: refused. The first valid answer wins; a repeat does not.
    expect(accepted).toEqual([false, false, false, true, false]);
    expect(summary.scanner?.probes?.origins).toEqual([{ origin: ATTACHED, status: 'answered' }]);
    expect(probes.runs[0]?.scope.origins).toEqual([ATTACHED]);
  });

  it('settles an open question when the run ends; a late answer is not accepted', async () => {
    let question: { runId: string; origin: string } | undefined;
    const { handlers, done, probes } = setup({ probeAuthorisation: 'answer' }, (event, runId) => {
      if (event.type === 'log' && event.probeAuthorisation !== undefined) {
        question = { runId, origin: event.probeAuthorisation.origin };
      }
    });
    await handlers['engine.run.start']({ target, mode: 'deep' });
    const summary = await done;
    expect(question).toBeDefined();
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes).toMatchObject({
      status: 'not_run',
      reason: 'not_authorised',
      origins: [{ origin: ATTACHED, status: 'not_answered' }],
    });
    if (question === undefined) return;
    await expect(handlers['engine.run.probeAuthorisation.confirm'](question)).resolves.toEqual({
      accepted: false,
    });
    const row = db.db.select().from(runs).where(eq(runs.id, question.runId)).get();
    expect(row?.status).toBe('completed');
  }, 20_000);

  it('freezes the decision before PROBING starts: an answer after that is not accepted', async () => {
    let late: Promise<{ accepted: boolean }> | undefined;
    let question: string | undefined;
    const { handlers, done, probes } = setup({ probeAuthorisation: 'answer' }, (event, runId) => {
      if (event.type === 'log' && event.probeAuthorisation !== undefined) {
        question = event.probeAuthorisation.origin;
      }
      if (event.type === 'phase' && event.phase === 'probing' && event.status === 'started') {
        late = handlers['engine.run.probeAuthorisation.confirm']({
          runId,
          origin: question ?? ATTACHED,
        });
      }
    });
    await handlers['engine.run.start']({ target, mode: 'deep' });
    const summary = await done;
    expect(question).toBe(ATTACHED);
    await expect(late).resolves.toEqual({ accepted: false });
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: ATTACHED, status: 'not_answered' },
    ]);
  }, 20_000);

  it('answers a question about a pinned *.localhost origin', async () => {
    const pinned = 'http://app.localhost:3999';
    let accepted: Promise<{ accepted: boolean }> | undefined;
    const { handlers, done, probes } = setup(
      { probeAuthorisation: 'answer' },
      (event, runId) => {
        const request = event.type === 'log' ? event.probeAuthorisation : undefined;
        if (request === undefined) return;
        accepted = handlers['engine.run.probeAuthorisation.confirm']({
          runId,
          origin: `${request.origin}/`,
        });
      },
      pinned,
    );
    await handlers['engine.run.start']({
      target: { kind: 'attach', url: `${pinned}/` },
      mode: 'deep',
    });
    const summary = await done;
    await expect(accepted).resolves.toEqual({ accepted: true });
    expect(summary.scanner?.probes?.origins).toEqual([{ origin: pinned, status: 'answered' }]);
    expect(probes.runs[0]?.scope.origins).toEqual([pinned]);
  }, 20_000);

  it.each(['http://app.localhost:3999', 'http://app.localhost.:3999'])(
    'resolves a *.localhost pre-authorisation against the run pins (%s)',
    async (pinned) => {
      const { handlers, done, probes } = setup({}, () => undefined, pinned);
      const result = await handlers['engine.run.startWithProbes']({
        target: { kind: 'attach', url: `${pinned}/` },
        mode: 'deep',
        probeOrigins: [pinned],
      });
      expect(result.ok).toBe(true);
      const summary = await done;
      expect(summary.scanner?.probes?.origins).toEqual([
        { origin: pinned, status: 'pre_authorised' },
      ]);
      expect(probes.runs[0]?.scope.origins).toEqual([pinned]);
    },
    20_000,
  );

  it('shows the pending question to the shell, and nothing once it is settled', async () => {
    const seen: unknown[] = [];
    const { handlers, done } = setup({ probeAuthorisation: 'answer' }, (event, runId) => {
      const request = event.type === 'log' ? event.probeAuthorisation : undefined;
      if (request === undefined) return;
      void (async () => {
        const ref = { runId, origin: `${request.origin}/` };
        seen.push((await handlers['engine.run.probeAuthorisation.pending'](ref)).request);
        seen.push(
          (await handlers['engine.run.probeAuthorisation.pending']({ ...ref, runId: 'other' }))
            .request,
        );
        await handlers['engine.run.probeAuthorisation.confirm'](ref);
        seen.push((await handlers['engine.run.probeAuthorisation.pending'](ref)).request);
      })();
    });
    await handlers['engine.run.start']({ target, mode: 'deep' });
    await done;
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({ origin: ATTACHED, kind: 'attached' });
    expect(seen.slice(1)).toEqual([null, null]);
  }, 20_000);

  it('limits every origin to probeOnly when the engine sets it', async () => {
    const { handlers, done, probes } = setup({ probeOnly: [] });
    await handlers['engine.run.startWithProbes']({
      target,
      mode: 'deep',
      probeOrigins: [ATTACHED],
    });
    const summary = await done;
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: ATTACHED, status: 'not_answered' },
    ]);
  }, 20_000);

  it('without the option nothing is asked and the attached origin is not probed', async () => {
    const events: RunEvent[] = [];
    const { handlers, done, probes } = setup({}, (event) => events.push(event));
    await handlers['engine.run.start']({ target, mode: 'deep' });
    const summary = await done;
    expect(
      events.some((event) => event.type === 'log' && event.probeAuthorisation !== undefined),
    ).toBe(false);
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes?.reason).toBe('not_authorised');
  });
});

describe('renderer methods never grant probes', () => {
  const call = (handlers: ReturnType<typeof setup>['handlers'], method: string, params: unknown) =>
    dispatchRequest(contract, handlers, { jsonrpc: '2.0', id: 1, method, params });

  it('refuses probeOrigins on engine.run.start and starts nothing', async () => {
    const { handlers } = setup({});
    const reply = await call(handlers, 'engine.run.start', {
      target,
      mode: 'deep',
      probeOrigins: [ATTACHED],
    });
    expect(reply).toMatchObject({ error: { message: 'Invalid params' } });
    expect(db.db.select().from(runs).all()).toEqual([]);
  });

  it('takes only a decline through the renderer answer', async () => {
    let reply: Promise<unknown> | undefined;
    const { handlers, done, probes } = setup({ probeAuthorisation: 'answer' }, (event, runId) => {
      const request = event.type === 'log' ? event.probeAuthorisation : undefined;
      if (request === undefined) return;
      reply = call(handlers, 'engine.run.probeAuthorisation.answer', {
        runId,
        origin: request.origin,
        authorise: true,
      });
    });
    await handlers['engine.run.start']({ target, mode: 'deep' });
    const summary = await done;
    await expect(reply).resolves.toMatchObject({ error: { message: 'Invalid params' } });
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: ATTACHED, status: 'not_answered' },
    ]);
  }, 20_000);

  it('keeps the grant methods out of the renderer exposure', () => {
    expect(contract['engine.run.startWithProbes'].exposure).toBe('internal');
    expect(contract['engine.run.probeAuthorisation.confirm'].exposure).toBe('internal');
  });
});

describe('probeDeclined', () => {
  it('records a declined origin without asking', async () => {
    const events: RunEvent[] = [];
    const { handlers, done, probes } = setup({ probeAuthorisation: 'answer' }, (event) =>
      events.push(event),
    );
    const result = await handlers['engine.run.start']({
      target,
      mode: 'deep',
      probeDeclined: [`${ATTACHED}/`],
    });
    expect(result.ok).toBe(true);
    const summary = await done;
    expect(
      events.some((event) => event.type === 'log' && event.probeAuthorisation !== undefined),
    ).toBe(false);
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes).toMatchObject({
      status: 'not_run',
      reason: 'not_authorised',
      origins: [{ origin: ATTACHED, status: 'declined' }],
    });
  });

  it('wins over a grant for the same origin', async () => {
    const { handlers, done, probes } = setup({});
    await handlers['engine.run.startWithProbes']({
      target,
      mode: 'deep',
      probeOrigins: [ATTACHED],
      probeDeclined: [ATTACHED],
    });
    const summary = await done;
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes?.origins).toEqual([{ origin: ATTACHED, status: 'declined' }]);
  });

  it('refuses a run whose declined origin is not loopback', async () => {
    const { handlers } = setup({});
    const result = await handlers['engine.run.start']({
      target,
      mode: 'deep',
      probeDeclined: ['http://10.0.0.7:3000'],
    });
    expect(result).toMatchObject({ ok: false, code: 'invalid_target' });
    expect(db.db.select().from(runs).all()).toEqual([]);
  });
});

describe('probe authorisation history', () => {
  const history = () =>
    listConsentHistory(db, { kind: 'probe_authorisation' }).entries.map(
      ({ decision, origin, runId, path, action }) => ({ decision, origin, runId, path, action }),
    );

  it('records the grants and declines a run starts with', async () => {
    const other = 'http://127.0.0.1:4000';
    const { handlers, done } = setup({});
    const result = await handlers['engine.run.startWithProbes']({
      target,
      mode: 'deep',
      probeOrigins: [`${ATTACHED}/`],
      probeDeclined: [other],
    });
    if (!result.ok) throw new Error(result.message);
    await done;
    expect(history()).toEqual(
      expect.arrayContaining([
        { decision: 'granted', origin: ATTACHED, runId: result.runId, path: null, action: null },
        { decision: 'declined', origin: other, runId: result.runId, path: null, action: null },
      ]),
    );
    expect(history()).toHaveLength(2);
  });

  it('records one entry for the accepted in-run answer only', async () => {
    const answers: Promise<{ accepted: boolean }>[] = [];
    const { handlers, done } = setup({ probeAuthorisation: 'answer' }, (event, runId) => {
      const request = event.type === 'log' ? event.probeAuthorisation : undefined;
      if (request === undefined) return;
      answers.push(
        handlers['engine.run.probeAuthorisation.answer']({
          runId: '00000000-0000-4000-8000-000000000000',
          origin: request.origin,
          authorise: false,
        }),
        handlers['engine.run.probeAuthorisation.confirm']({ runId, origin: request.origin }),
        handlers['engine.run.probeAuthorisation.answer']({
          runId,
          origin: request.origin,
          authorise: false,
        }),
      );
    });
    const result = await handlers['engine.run.start']({ target, mode: 'deep' });
    if (!result.ok) throw new Error(result.message);
    await done;
    await Promise.all(answers);
    expect(history()).toEqual([
      { decision: 'granted', origin: ATTACHED, runId: result.runId, path: null, action: null },
    ]);
  });

  it('records a decline from an in-process front end', async () => {
    const { handlers, done } = setup({ probeAuthorisation: () => Promise.resolve(false) });
    const result = await handlers['engine.run.start']({ target, mode: 'deep' });
    if (!result.ok) throw new Error(result.message);
    await done;
    expect(history()).toEqual([
      { decision: 'declined', origin: ATTACHED, runId: result.runId, path: null, action: null },
    ]);
  });

  it('records nothing for a run refused before it starts', async () => {
    const { handlers } = setup({});
    await handlers['engine.run.startWithProbes']({
      target,
      mode: 'deep',
      probeOrigins: ['http://10.0.0.7:3000'],
    });
    expect(history()).toEqual([]);
  });
});
