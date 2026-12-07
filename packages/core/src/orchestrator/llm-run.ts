// The LLM part of one run (SPEC §3.2, §3.5, §4.7): calibration or warm-up in parallel with
// discovery, then PLANNING once the crawler has five pages (or finished), then GENERATING, whose
// streamed specs go to the runner queue as each one validates. Every call is debited from the
// run's single LlmCallBudget by the provider gate, recorded in `ai_runs` (redacted), and its text
// is emitted as `llm_token` events through a streaming redactor at line boundaries. When the
// provider cannot be used, the run continues LLM-free with a clear message.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { AiRun, LlmRoleUsage, RunEvent, RunLlmInfo, RunMode, RunPhase } from '@verdict/shared';
import { LlmCallBudget } from '../ai/budget.js';
import {
  CALIBRATION_MESSAGES,
  calibratedMaxTests,
  type CalibrationOutcome,
} from '../ai/calibrator.js';
import {
  ADAPTIVE_PROMPTS,
  SpecGenerator,
  type GeneratedSpec,
  type GenerateResult,
  type RejectionCounts,
} from '../ai/generator.js';
import {
  classifyLlmError,
  isProviderUnavailable,
  Planner,
  type LlmCallContext,
  type LlmCallRecord,
  type LlmFailure,
  type PlanningContext,
  type TestPlan,
} from '../ai/planner.js';
import { DEFAULT_IDLE_TIMEOUT_MS } from '../ai/providers/http.js';
import type { LlmPurpose } from '../ai/provider.js';
import {
  analyzeGroup,
  type AnalyzeOutcome,
  type FailureContextInput,
} from '../analysis/failure-analyzer.js';
import type { SpecIdentity } from '../memory/types.js';
import type { VerifyFindingInput, VerifyOutcome } from '../scanner/types.js';
import { verifyFinding } from '../scanner/verify/index.js';
import type { RedactionStream, Redactor } from '../security/redactor.js';
import { SpecValidator } from '../testing/spec-validator.js';
import { BUDGETS, type PhaseBudgets } from './budgets.js';
import type { LlmBinding, LlmStage } from './llm-stage.js';
import { raceAbort } from './run-helpers.js';

/** Applies the analysis reserve at the gate's debit, including provider-side fallback requests. */
class RunCallBudget extends LlmCallBudget {
  readonly analysisReserve = new AsyncLocalStorage<number>();

  override tryDebit(purpose: LlmPurpose | null): boolean {
    return this.remaining > (this.analysisReserve.getStore() ?? 0) && super.tryDebit(purpose);
  }
}

/** `llm_token` text is flushed at line boundaries or every this many characters (SPEC §3.6). */
export const LLM_TOKEN_FLUSH_CHARS = 256;
/** `ai_runs.prompt_hash` of the fixed calibration completion. */
const CALIBRATION_PROMPT_HASH = createHash('sha256')
  .update(JSON.stringify(CALIBRATION_MESSAGES))
  .digest('hex');
/** Calls set aside for generation while planning (SPEC §3.2). */
const GENERATE_RESERVE = 1;

/** What the run gives the LLM part: its events, phases, redactor and persistence. */
export interface LlmRunHost {
  readonly runId: string;
  readonly mode: RunMode;
  readonly budgets: PhaseBudgets;
  /** The run's work signal: global deadline and cancel. */
  readonly work: AbortSignal;
  /** The current redactor (rebuilt when secrets are added). */
  redactor(): Redactor;
  /** Adds a provider key to the redactor's dynamic set. */
  addSecret(secret: string): void;
  emit(event: RunEvent): void;
  log(level: 'info' | 'warn' | 'error', text: string): void;
  enterPhase(phase: RunPhase, llm?: RunLlmInfo): void;
  donePhase(phase: RunPhase, llm?: RunLlmInfo): void;
  skipPhase(phase: RunPhase, llm?: RunLlmInfo): void;
  /** Milliseconds left until the global deadline. */
  remainingMs(): number;
  /** Persists one redacted `ai_runs` row. */
  recordAiRun(row: AiRun): void;
  /**
   * Asked when the provider cannot be used, after the phase event that reports it: `true`
   * continues LLM-free, anything else stops the run. Absent: continue (the CLI falls back
   * automatically; the engine reports it in the events and the summary).
   */
  confirmFallback?(message: string): Promise<boolean>;
}

type Prepared =
  | { readonly status: 'disabled' | 'unavailable'; readonly message: string | null }
  | {
      readonly status: 'ready';
      readonly planner: LlmBinding;
      /** The analyzer role, or the planner when no analyzer can be used. */
      readonly analyzer: LlmBinding;
      readonly maxTests: number;
    };

export interface PlanAndGenerateInput {
  /** The project summary and inventory as of now (pages crawled so far). */
  readonly context: (maxTests: number) => PlanningContext;
  /** Routes and requested page URLs the validator accepts `goto` paths from. */
  readonly validatorInput: () => {
    readonly routes: readonly string[];
    readonly pageUrls: readonly string[];
  };
  /** The run budget: generation stops (recoverably) when it ends. */
  readonly runSignal: AbortSignal;
  /**
   * Registers a validated spec; `false` when it was dropped (a slug already queued, the run's
   * test cap). `deferred` (non-overlapped generation): it runs only after {@link release}.
   */
  readonly enqueue: (spec: GeneratedSpec, deferred: boolean) => boolean;
  /** Non-overlapped generation: the stream ended; the deferred specs may run now. */
  readonly release: () => void;
  /** Tests the run can still accept under its one test cap (smoke and generated together). */
  readonly room: () => number;
  /** Kept specs of the project: generated specs must not duplicate them (SPEC §3.4). */
  readonly existingSpecs?: () => readonly SpecIdentity[];
}

/** One failure group for the analyzer role (SPEC §8.1). */
export interface AnalyzeInput extends FailureContextInput {
  /** The ANALYZING sub-budget and the run's work signal. */
  readonly signal: AbortSignal;
  readonly phaseMs: number;
  /** `performance.now()` when ANALYZING started. */
  readonly phaseStart: number;
}

/** One scanner candidate for the verifier (SPEC §3.2, §7). */
export type VerifyInput = VerifyFindingInput & {
  /** The SCANNING sub-budget and the run's work signal. */
  readonly signal: AbortSignal;
  readonly phaseMs: number;
  /** `performance.now()` when SCANNING started. */
  readonly phaseStart: number;
};

/** One ADAPTING request (SPEC §4.7). */
export interface AdaptInput {
  /** The project summary and inventory (the `maxTests` field is replaced by {@link maxTests}). */
  readonly context: PlanningContext;
  /** The round's focus areas. */
  readonly plan: TestPlan;
  /** Specs requested this round (N, SPEC §3.1). */
  readonly maxTests: number;
  readonly routes: readonly string[];
  readonly pageUrls: readonly string[];
  /** Every spec the run has and the project's kept ones: none may be repeated. */
  readonly existing: readonly SpecIdentity[];
  /** The ADAPTING sub-budget and the run's work signal. */
  readonly signal: AbortSignal;
  readonly phaseMs: number;
  readonly onSpec: (spec: GeneratedSpec) => void;
}

export interface AdaptOutcome {
  /** `unavailable`: no planner model can be used now (nothing accepted). */
  readonly status: 'done' | 'unavailable';
  readonly generated: number;
  readonly accepted: number;
  readonly rejected: RejectionCounts;
  readonly failure: LlmFailure | null;
}

/**
 * Thrown into the run when the user declined to continue without the LLM; the run then ends as
 * cancelled with this (redacted) reason.
 */
export class LlmFallbackDeclined extends Error {
  override readonly name = 'LlmFallbackDeclined';
}

function counts(purposes: readonly (LlmPurpose | null)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const purpose of purposes) {
    const key = purpose ?? 'unknown';
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

export class LlmRun {
  readonly budget: RunCallBudget;
  private readonly stage: LlmStage;
  private readonly host: LlmRunHost;
  private readonly stopController = new AbortController();
  private readonly planner = new Planner();
  private readonly generator = new SpecGenerator();
  private prepared: Promise<Prepared> | null = null;
  private status: RunLlmInfo['status'] = 'disabled';
  private roles: readonly LlmRoleUsage[] = [];
  private message: string | null = null;
  private latencyMs = 0;
  private tokensPerSec: number | null = null;
  private calibratedEstimate: number | null = null;
  private generatedSpecs = 0;
  private readonly tokenStreams = new Map<
    string,
    { readonly stream: RedactionStream; readonly purpose: LlmPurpose; text: string }
  >();

  constructor(stage: LlmStage, host: LlmRunHost) {
    this.stage = stage;
    this.host = host;
    this.budget = new RunCallBudget(BUDGETS[host.mode].llmCalls);
  }

  /** Starts preparation (roles, keys, calibration or warm-up) in parallel with discovery. */
  start(): void {
    this.prepared ??= this.prepare().catch((error: unknown): Prepared => {
      const text = `the LLM could not be prepared: ${error instanceof Error ? error.message : String(error)}`;
      return this.unavailable(text);
    });
  }

  /**
   * Resolves `true` once preparation finished with the planner ready, `false` when the LLM is
   * disabled or cannot be used. Never rejects.
   */
  async ready(): Promise<boolean> {
    this.start();
    const prepared = await (this.prepared ?? this.prepare());
    return prepared.status === 'ready';
  }

  /** Stops preparation that is still running (the run ended before planning). */
  async stop(): Promise<void> {
    this.stopController.abort(new Error('run ended'));
    await this.prepared;
  }

  /** The LLM part of the summary. */
  info(): RunLlmInfo {
    return {
      status: this.status,
      roles: [...this.roles],
      cloudModel: this.roles.some((role) => role.cloud),
      message: this.message,
      calls: counts(this.budget.debits().map((debit) => debit.purpose)),
      analysisSlots: this.budget.analysisSlots(0),
    };
  }

  metrics(): {
    llmCalls: Record<string, number>;
    llmLatencyMs: number;
    tokensPerSec: number | null;
    calibratedEstimate: number | null;
    generatedSpecs: number;
  } {
    return {
      llmCalls: counts(this.budget.debits().map((debit) => debit.purpose)),
      llmLatencyMs: this.latencyMs,
      tokensPerSec: this.tokensPerSec,
      calibratedEstimate: this.calibratedEstimate,
      generatedSpecs: this.generatedSpecs,
    };
  }

  // ---------------------------------------------------------------- preparation

  private unavailable(message: string): Prepared {
    this.status = 'unavailable';
    this.message = this.host.redactor().redact(message);
    return { status: 'unavailable', message: this.message };
  }

  private prepareSignal(): AbortSignal {
    return AbortSignal.any([
      this.host.work,
      this.stopController.signal,
      AbortSignal.timeout(Math.max(1, this.host.budgets.planMs)),
    ]);
  }

  private async prepare(): Promise<Prepared> {
    const session = await this.stage.open({
      budget: this.budget,
      onSecret: (secret) => {
        this.host.addSecret(secret);
      },
      redactor: () => this.host.redactor(),
    });
    this.roles = session.roles;
    if (session.status === 'disabled') {
      this.status = 'disabled';
      this.message = session.message;
      return { status: 'disabled', message: session.message };
    }
    if (session.status === 'unavailable') return this.unavailable(session.message);
    for (const warning of session.warnings) this.host.log('warn', warning);

    const planner = session.planner;
    const label = `${planner.profile.label} (${planner.provider.origin})`;
    const roles = {
      planner: { profileId: planner.profile.id, model: planner.target.model },
      analyzer: null,
    };
    const calibrator = this.stage.calibrator;
    const signal = this.prepareSignal();
    const deadlineMs = Math.max(1, Math.min(this.host.budgets.planMs, this.host.remainingMs()));
    let tokensPerSec: number | null = null;
    if (calibrator.isDue(roles)) {
      // The calibration completion is also the warm-up, debited as one call (SPEC §3.5).
      const usedBefore = this.budget.used;
      const outcome = await calibrator.ensure({
        roles,
        provider: planner.provider,
        signal,
        deadlineMs,
        idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      });
      this.recordCalibration(planner, outcome, usedBefore);
      if (outcome.status === 'measured' || outcome.status === 'cached') {
        tokensPerSec = outcome.record.tokensPerSec;
      } else if (outcome.status === 'failed') {
        const failure = classifyLlmError(outcome.error);
        if (isProviderUnavailable(failure)) {
          return this.unavailable(
            `the planner provider ${label} cannot be used: ${failure.message}`,
          );
        }
        if (!signal.aborted) {
          this.host.log(
            'warn',
            `calibration failed (${failure.message}); using the mode's test cap`,
          );
        }
      }
    } else {
      tokensPerSec = calibrator.fresh(roles.planner)?.tokensPerSec ?? null;
      // Only Ollama has a no-completion keep-alive load (SPEC §3.5); it is not debited.
      if (planner.provider.warmUp !== undefined) {
        try {
          await planner.provider.warmUp(planner.target.model, signal);
        } catch (error) {
          const failure = classifyLlmError(error);
          if (isProviderUnavailable(failure)) {
            return this.unavailable(
              `the planner provider ${label} cannot be used: ${failure.message}`,
            );
          }
        }
      }
    }
    const cap = BUDGETS[this.host.mode].maxTests;
    let maxTests = cap;
    if (tokensPerSec !== null) {
      this.tokensPerSec = tokensPerSec;
      const estimate = calibratedMaxTests({
        generateBudgetSec: this.host.budgets.generateMs / 1000,
        tokensPerSec,
        maxTests: cap,
      });
      maxTests = estimate.maxTests;
      this.calibratedEstimate = estimate.maxTests;
      this.host.log(
        'info',
        `calibrated estimate: ~${String(estimate.maxTests)} generated test(s) at ${tokensPerSec.toFixed(1)} tokens/s`,
      );
    }
    this.status = 'ready';
    const analyzer = session.analyzer ?? planner;
    return { status: 'ready', planner, analyzer, maxTests };
  }

  /**
   * One `ai_runs` row per debited calibration attempt (an adapter may retry inside the call), each
   * linked to the one before it; the last carries the measurement.
   */
  private recordCalibration(
    planner: LlmBinding,
    outcome: CalibrationOutcome,
    usedBefore: number,
  ): void {
    const attempts = this.budget
      .debits()
      .slice(usedBefore)
      .filter((debit) => debit.purpose === null || debit.purpose === 'calibrate').length;
    if (attempts === 0) return;
    let retryOf: string | null = null;
    for (let attempt = 1; attempt < attempts; attempt += 1) {
      const id = randomUUID();
      this.record({
        id,
        purpose: 'calibrate',
        profileId: planner.profile.id,
        providerOrigin: planner.provider.origin,
        model: planner.target.model,
        promptHash: CALIBRATION_PROMPT_HASH,
        inputTokens: null,
        outputTokens: null,
        usageReported: false,
        latencyMs: 0,
        tokensPerSec: null,
        parseOk: false,
        retryOf,
      });
      retryOf = id;
    }
    const measured = outcome.status === 'measured' ? outcome : null;
    this.record({
      id: randomUUID(),
      purpose: 'calibrate',
      profileId: planner.profile.id,
      providerOrigin: planner.provider.origin,
      model: planner.target.model,
      promptHash: CALIBRATION_PROMPT_HASH,
      inputTokens: null,
      outputTokens: measured?.outputTokens ?? null,
      usageReported: measured?.usageReported ?? false,
      latencyMs: measured?.latencyMs ?? 0,
      tokensPerSec: measured?.record.tokensPerSec ?? null,
      parseOk: measured !== null,
      retryOf,
    });
  }

  private record(record: LlmCallRecord): void {
    this.latencyMs += record.latencyMs;
    const redact = (text: string): string => this.host.redactor().redact(text);
    this.host.recordAiRun({
      ...record,
      runId: this.host.runId,
      profileId: redact(record.profileId),
      providerOrigin: redact(record.providerOrigin),
      model: redact(record.model),
      promptHash: redact(record.promptHash),
    });
  }

  // ---------------------------------------------------------------- llm_token

  private onText(callId: string, purpose: LlmPurpose, text: string): void {
    let entry = this.tokenStreams.get(callId);
    if (entry === undefined) {
      entry = { stream: this.host.redactor().stream(), purpose, text: '' };
      this.tokenStreams.set(callId, entry);
    }
    entry.text += entry.stream.push(text);
    const lineEnd = entry.text.lastIndexOf('\n');
    if (lineEnd !== -1) {
      this.emitToken(callId, purpose, entry.text.slice(0, lineEnd + 1));
      entry.text = entry.text.slice(lineEnd + 1);
    }
    while (entry.text.length >= LLM_TOKEN_FLUSH_CHARS) {
      this.emitToken(callId, purpose, entry.text.slice(0, LLM_TOKEN_FLUSH_CHARS));
      entry.text = entry.text.slice(LLM_TOKEN_FLUSH_CHARS);
    }
  }

  private onCallEnd(callId: string): void {
    const entry = this.tokenStreams.get(callId);
    if (entry === undefined) return;
    this.tokenStreams.delete(callId);
    const rest = entry.text + entry.stream.end();
    if (rest !== '') this.emitToken(callId, entry.purpose, rest);
  }

  private emitToken(callId: string, purpose: LlmPurpose, token: string): void {
    if (token === '') return;
    this.host.emit({ type: 'llm_token', callId, token, purpose });
  }

  // ---------------------------------------------------------------- planning and generation

  private callContext(
    binding: LlmBinding,
    signal: AbortSignal,
    phaseMs: number,
    phaseStart: number,
  ): LlmCallContext {
    return {
      target: binding.target,
      budget: this.budget,
      redactor: this.host.redactor(),
      signal,
      deadlineMs: () =>
        Math.max(1, Math.min(phaseMs - (performance.now() - phaseStart), this.host.remainingMs())),
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      onText: (callId, purpose, text) => {
        this.onText(callId, purpose, text);
      },
      onCallEnd: (callId) => {
        this.onCallEnd(callId);
      },
      onRecord: (record) => {
        this.record(record);
      },
    };
  }

  /**
   * Reports that the provider cannot be used, through `report` (the phase event that carries the
   * LLM status, so a front end can show the question), then continues without the LLM or stops
   * the run when the user declines.
   */
  private async fallBack(message: string, report: (info: RunLlmInfo) => void): Promise<void> {
    this.status = 'unavailable';
    this.message = this.host.redactor().redact(message);
    report(this.info());
    if (this.host.confirmFallback === undefined) {
      this.host.log('error', `${this.message}; continuing without the LLM (smoke tests only)`);
      return;
    }
    this.host.log(
      'error',
      `${this.message}; waiting for the choice to continue without the LLM or stop the run`,
    );
    const answer: unknown = await raceAbort(
      this.host.confirmFallback(this.message),
      this.host.work,
    );
    if (answer !== true) throw new LlmFallbackDeclined(this.message);
    this.host.log('warn', 'continuing without the LLM (smoke tests only)');
  }

  /**
   * PLANNING then GENERATING. Resolves when generation has ended; rejects only when the run was
   * stopped (deadline, cancel) or the user declined the LLM-free fallback.
   */
  async planAndGenerate(input: PlanAndGenerateInput): Promise<void> {
    this.start();
    const prepared = await raceAbort(this.prepared ?? this.prepare(), this.host.work);
    if (prepared.status !== 'ready') {
      if (prepared.status === 'disabled') this.host.skipPhase('planning', this.info());
      else {
        await this.fallBack(prepared.message ?? 'the LLM provider cannot be used', (info) => {
          this.host.skipPhase('planning', info);
        });
      }
      return;
    }

    const { planner } = prepared;
    // One test cap for the run: generated specs get what smoke specs left of it.
    const maxTests = Math.min(prepared.maxTests, input.room());
    if (maxTests < 1) {
      this.host.log('info', 'the test cap is already reached; nothing is planned or generated');
      this.host.skipPhase('planning', this.info());
      this.host.skipPhase('generating');
      return;
    }
    this.host.enterPhase('planning', this.info());
    const planStart = performance.now();
    const planSignal = AbortSignal.any([
      this.host.work,
      input.runSignal,
      AbortSignal.timeout(Math.max(1, this.host.budgets.planMs)),
    ]);
    const context = input.context(maxTests);
    const plan = await this.planner.plan({
      ...this.callContext(planner, planSignal, this.host.budgets.planMs, planStart),
      context,
      reserveAfter: GENERATE_RESERVE,
    });
    this.host.work.throwIfAborted();
    if (!plan.ok) {
      await this.planFailed(plan.failure, planner);
      return;
    }
    this.host.donePhase('planning');
    this.host.log('info', `planned ${String(plan.plan.tests.length)} test(s)`);

    this.host.enterPhase('generating');
    const generateStart = performance.now();
    const generateSignal = AbortSignal.any([
      this.host.work,
      input.runSignal,
      AbortSignal.timeout(Math.max(1, this.host.budgets.generateMs)),
    ]);
    const { routes, pageUrls } = input.validatorInput();
    const existing = input.existingSpecs?.() ?? [];
    const validator = new SpecValidator({
      routes: routes.map((path) => ({ path })),
      pages: pageUrls.map((requestedUrl) => ({ requestedUrl })),
      existingSpecs: existing,
    });
    let queued = 0;
    const result: GenerateResult = await this.generator.generate({
      ...this.callContext(planner, generateSignal, this.host.budgets.generateMs, generateStart),
      context: { ...input.context(maxTests), maxTests },
      plan: plan.plan,
      validator,
      existing,
      overlap: planner.overlap,
      fatal: this.host.work,
      onSpec: (spec, deferred) => {
        if (input.enqueue(spec, deferred)) queued += 1;
      },
      onRelease: () => {
        input.release();
      },
    });
    this.generatedSpecs += result.generated;
    this.host.work.throwIfAborted();
    const rejected = Object.entries(result.rejected)
      .map(([reason, n]) => `${String(n)} ${reason.replaceAll('_', ' ')}`)
      .join(', ');
    this.host.log(
      'info',
      `generated ${String(result.generated)} spec(s): ${String(queued)} queued${rejected === '' ? '' : `, rejected: ${rejected}`}`,
    );
    if (result.failure !== null) {
      if (result.accepted === 0 && isProviderUnavailable(result.failure)) {
        await this.fallBack(this.providerMessage(planner, result.failure), (info) => {
          this.host.donePhase('generating', info);
        });
        return;
      }
      this.host.log(
        'warn',
        `generation ended early (${result.failure.message}); ${String(queued)} accepted spec(s) keep running`,
      );
    }
    this.host.donePhase('generating');
  }

  /**
   * Whether ADAPTING can request specs now (SPEC §3.2, §4.7): `ready` with the planner ready and a
   * call left on the counter. Never rejects.
   */
  async adaptAvailability(): Promise<'ready' | 'no_model' | 'no_calls'> {
    return this.analysisAvailability();
  }

  /** The calibrated estimate of generated tests, or null when the LLM is not ready. */
  async calibratedMaxTests(): Promise<number | null> {
    if (this.prepared === null) return null;
    const prepared = await this.prepared;
    return prepared.status === 'ready' ? prepared.maxTests : null;
  }

  /**
   * One ADAPTING request (SPEC §4.7): a generate call with the adaptive prompt whose plan is the
   * round's focus areas, streamed and validated like generation (`SpecValidator`: schema, known
   * routes, no repeat of `existing`). Accepted specs go to `onSpec` as they validate; the caller
   * runs them after the call. Debited by the gate like every inference request. Rejects only when
   * the run was stopped (deadline, cancel); a provider failure is reported, never thrown.
   */
  async adapt(input: AdaptInput): Promise<AdaptOutcome> {
    const prepared = this.prepared === null ? null : await this.prepared;
    if (prepared?.status !== 'ready' || this.status !== 'ready') {
      return { status: 'unavailable', generated: 0, accepted: 0, rejected: {}, failure: null };
    }
    const { planner } = prepared;
    const start = performance.now();
    const validator = new SpecValidator({
      routes: input.routes.map((path) => ({ path })),
      pages: input.pageUrls.map((requestedUrl) => ({ requestedUrl })),
      existingSpecs: input.existing,
    });
    const result = await this.generator.generate({
      ...this.callContext(planner, input.signal, input.phaseMs, start),
      context: { ...input.context, maxTests: input.maxTests },
      plan: input.plan,
      validator,
      existing: input.existing,
      overlap: planner.overlap,
      fatal: this.host.work,
      prompts: ADAPTIVE_PROMPTS,
      onSpec: (spec) => {
        input.onSpec(spec);
      },
    });
    this.generatedSpecs += result.generated;
    this.host.work.throwIfAborted();
    const failure = result.failure;
    const unavailable = failure !== null && isProviderUnavailable(failure);
    if (failure !== null) {
      this.host.log(
        'warn',
        unavailable
          ? `adaptive request failed: ${this.providerMessage(planner, failure)}`
          : `adaptive request ended early (${failure.message}); ${String(result.accepted)} spec(s) accepted`,
      );
    }
    return {
      status: unavailable && result.accepted === 0 ? 'unavailable' : 'done',
      generated: result.generated,
      accepted: result.accepted,
      rejected: result.rejected,
      failure: result.failure,
    };
  }

  /**
   * Whether failure analysis can call a model now (SPEC §3.2): `ready` with the LLM ready and a
   * call left on the counter beyond `reserve` (calls kept for later adaptive rounds; analysis
   * never borrows them, nor anything beyond the counter). Never rejects.
   */
  async analysisAvailability(reserve = 0): Promise<'ready' | 'no_model' | 'no_calls'> {
    if (this.prepared === null) return 'no_model';
    const prepared = await this.prepared;
    if (prepared.status !== 'ready' || this.status !== 'ready') return 'no_model';
    return this.budget.remaining >= 1 + Math.max(0, reserve) ? 'ready' : 'no_calls';
  }

  /** The analyzer role's usage, for logs. */
  async analyzerLabel(): Promise<string | null> {
    if (this.prepared === null) return null;
    const prepared = await this.prepared;
    if (prepared.status !== 'ready') return null;
    const { analyzer } = prepared;
    return `${analyzer.profile.label}/${analyzer.target.model}`;
  }

  /**
   * One `analyze_failure` call for a group the catalog did not explain, with the analyzer role
   * (SPEC §8.1). Debited by the gate; recorded in `ai_runs`; its text is streamed as `llm_token`.
   * Null when no model can be used: the caller takes the deterministic fallback.
   */
  async analyze(input: AnalyzeInput, reserve: number): Promise<AnalyzeOutcome | null> {
    const prepared = this.prepared === null ? null : await this.prepared;
    if (prepared?.status !== 'ready' || this.status !== 'ready') return null;
    return this.budget.analysisReserve.run(reserve, () =>
      analyzeGroup({
        ...this.callContext(prepared.analyzer, input.signal, input.phaseMs, input.phaseStart),
        reserveAfter: reserve,
        group: input.group,
        locations: input.locations,
        excerpts: input.excerpts,
        frameworkNotes: input.frameworkNotes,
      }),
    );
  }

  /**
   * One `verify_finding` call for a low-confidence scanner candidate, with the analyzer role (the
   * planner when no analyzer can be used). Debited by the gate; recorded in `ai_runs`; its text is
   * streamed as `llm_token`. Verification has no reserved calls: `reserve` (default 0) only keeps
   * calls for later work. Null when no model can be used: the candidate stays `unverified`.
   */
  async verify(input: VerifyInput, reserve = 0): Promise<VerifyOutcome | null> {
    const prepared = this.prepared === null ? null : await this.prepared;
    if (prepared?.status !== 'ready' || this.status !== 'ready') return null;
    const { signal, phaseMs, phaseStart, ...request } = input;
    return this.budget.analysisReserve.run(reserve, () =>
      verifyFinding(this.callContext(prepared.analyzer, signal, phaseMs, phaseStart), {
        ...request,
        reserveAfter: reserve,
      }),
    );
  }

  private providerMessage(planner: LlmBinding, failure: LlmFailure): string {
    return `the planner provider ${planner.profile.label} (${planner.provider.origin}) cannot be used: ${failure.message}`;
  }

  /** Ends PLANNING after a failed plan call. */
  private async planFailed(failure: LlmFailure, planner: LlmBinding): Promise<void> {
    if (isProviderUnavailable(failure)) {
      await this.fallBack(this.providerMessage(planner, failure), (info) => {
        this.host.donePhase('planning', info);
      });
    } else {
      this.host.donePhase('planning');
      this.host.log(
        'warn',
        `planning failed (${failure.message}); continuing with smoke tests only`,
      );
    }
    this.host.skipPhase('generating');
  }
}
