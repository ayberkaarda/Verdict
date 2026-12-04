// Hardware calibration (SPEC §3.5). A fixed short completion measures the planner model's
// throughput; the result is cached per profile, model and machine for 7 days and turns the
// generate sub-budget into a calibrated `maxTests`. The calibration request is an inference
// request, so it is debited from the run's LlmCallBudget by the provider gate like any other.
import { createHash, randomUUID } from 'node:crypto';
import { cpus, hostname, totalmem } from 'node:os';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseService } from '../db/database.js';
import { calibration } from '../db/schema.js';
import type { RoleAssignments, RoleSelection } from './profiles/types.js';
import type { AIProvider, ProviderAdapter, TokenUsage } from './provider.js';

export const CALIBRATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Average size of one generated spec in output tokens. */
export const AVG_SPEC_TOKENS = 250;

export interface CalibrationKey {
  readonly profileId: string;
  readonly model: string;
  readonly machineId: string;
}

export interface CalibrationRecord extends CalibrationKey {
  readonly tokensPerSec: number;
  /** True when output tokens were estimated from text because the server reported no usage. */
  readonly estimated: boolean;
  readonly measuredAt: number;
}

export interface CalibrationCache {
  /** The most recent record for the key, fresh or not. */
  latest(key: CalibrationKey): CalibrationRecord | null;
  save(record: CalibrationRecord): void;
}

/** Cache over the `calibration` table. */
export class DbCalibrationCache implements CalibrationCache {
  private readonly db: DatabaseService;
  private readonly newId: () => string;

  constructor(db: DatabaseService, newId: () => string = randomUUID) {
    this.db = db;
    this.newId = newId;
  }

  latest(key: CalibrationKey): CalibrationRecord | null {
    const row = this.db.db
      .select()
      .from(calibration)
      .where(
        and(
          eq(calibration.profileId, key.profileId),
          eq(calibration.model, key.model),
          eq(calibration.machineId, key.machineId),
        ),
      )
      .orderBy(desc(calibration.measuredAt))
      .limit(1)
      .get();
    if (row === undefined) return null;
    return {
      profileId: row.profileId,
      model: row.model,
      machineId: row.machineId,
      tokensPerSec: row.tokensPerSec,
      estimated: row.estimated,
      measuredAt: row.measuredAt,
    };
  }

  save(record: CalibrationRecord): void {
    this.db.db
      .insert(calibration)
      .values({ id: this.newId(), ...record })
      .run();
  }
}

export class MemoryCalibrationCache implements CalibrationCache {
  private readonly records: CalibrationRecord[] = [];

  latest(key: CalibrationKey): CalibrationRecord | null {
    let best: CalibrationRecord | null = null;
    for (const record of this.records) {
      if (
        record.profileId === key.profileId &&
        record.model === key.model &&
        record.machineId === key.machineId &&
        (best === null || record.measuredAt > best.measuredAt)
      ) {
        best = record;
      }
    }
    return best;
  }

  save(record: CalibrationRecord): void {
    this.records.push(record);
  }
}

/** A stable identifier for this machine's hardware; no personal data leaves the hash. */
export function machineId(): string {
  const cpu = cpus();
  const material = [hostname(), cpu[0]?.model ?? 'cpu', String(cpu.length), String(totalmem())];
  return createHash('sha256').update(material.join('\n')).digest('hex').slice(0, 32);
}

/** Rough token count of text (about four characters per token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Timings in milliseconds from one monotonic clock. */
export interface ThroughputSample {
  readonly adapter: ProviderAdapter;
  /** `null` when the stream ended without a usage report. */
  readonly usage: TokenUsage | null;
  readonly text: string;
  readonly startedAt: number;
  readonly firstChunkAt: number | null;
  readonly lastChunkAt: number | null;
  readonly endedAt: number;
}

export interface Throughput {
  readonly tokensPerSec: number;
  readonly estimated: boolean;
  readonly outputTokens: number;
}

/**
 * Tokens per second from one calibration completion:
 * - Ollama: `eval_count * 1e9 / eval_duration` (`eval_duration` in ns); a missing or zero
 *   duration falls back to wall time.
 * - Otherwise: reported output tokens over the wall time from first to last streamed token. With
 *   no usage, tokens are estimated from the text and the result is marked `estimated`.
 * Wall time falls back to request start → end when only one chunk arrived; `null` when no time
 * elapsed or no token was produced.
 */
export function measureThroughput(sample: ThroughputSample): Throughput | null {
  const reported = sample.usage?.outputTokens ?? null;
  const tokens = reported ?? estimateTokens(sample.text);
  const estimated = reported === null;
  if (!Number.isFinite(tokens) || tokens <= 0) return null;

  const evalNs = sample.usage?.generationNs ?? null;
  if (sample.adapter === 'ollama' && reported !== null && evalNs !== null && evalNs > 0) {
    return { tokensPerSec: (reported * 1e9) / evalNs, estimated: false, outputTokens: reported };
  }

  let wallMs =
    sample.firstChunkAt !== null && sample.lastChunkAt !== null
      ? sample.lastChunkAt - sample.firstChunkAt
      : 0;
  if (!(wallMs > 0)) wallMs = sample.endedAt - sample.startedAt;
  if (!(wallMs > 0)) return null;
  return { tokensPerSec: (tokens * 1000) / wallMs, estimated, outputTokens: tokens };
}

export interface MaxTestsEstimate {
  readonly maxTests: number;
  /** Estimates below 5 are allowed and shown as such. */
  readonly belowFive: boolean;
}

/** `clamp(floor(generateBudgetSec * tokensPerSec / AVG_SPEC_TOKENS), 1, maxTests)`. */
export function calibratedMaxTests(input: {
  readonly generateBudgetSec: number;
  readonly tokensPerSec: number;
  readonly maxTests: number;
}): MaxTestsEstimate {
  const cap = Math.max(1, Math.floor(input.maxTests));
  const raw = Math.floor((input.generateBudgetSec * input.tokensPerSec) / AVG_SPEC_TOKENS);
  const value = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), cap) : 1;
  return { maxTests: value, belowFive: value < 5 };
}

/** The fixed calibration completion. */
export const CalibrationOutputSchema = z.object({ numbers: z.array(z.number()) });

export const CALIBRATION_MESSAGES = [
  { role: 'system', content: 'Answer with JSON only.' },
  {
    role: 'user',
    content: 'Return {"numbers": [...]} with the integers from 1 to 40 in ascending order.',
  },
] as const;

const CALIBRATION_MAX_OUTPUT_TOKENS = 200;

/** True when `text` is the fixed calibration answer's shape with at least one number. */
export function isCalibrationAnswer(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  const parsed = CalibrationOutputSchema.safeParse(value);
  return parsed.success && parsed.data.numbers.length > 0;
}

export type CalibrationOutcome =
  | { readonly status: 'no_planner' }
  | { readonly status: 'cached'; readonly record: CalibrationRecord }
  | {
      readonly status: 'measured';
      readonly record: CalibrationRecord;
      readonly latencyMs: number;
      readonly outputTokens: number;
      readonly usageReported: boolean;
    }
  | { readonly status: 'failed'; readonly error: unknown };

export interface CalibratorOptions {
  readonly cache: CalibrationCache;
  readonly machineId?: string;
  /** Wall clock for `measuredAt` and freshness. */
  readonly now?: () => number;
  /** Monotonic clock in ms for throughput timing. */
  readonly monotonic?: () => number;
  readonly maxAgeMs?: number;
}

export interface CalibrateRequest {
  /** Calibration measures the planner role, because generation is what it predicts. */
  readonly roles: RoleAssignments;
  /** The planner profile's provider, wrapped by its ProviderGate. */
  readonly provider: AIProvider;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly idleTimeoutMs: number;
  /** `[Recalibrate]`: measure even when a fresh record exists. */
  readonly force?: boolean;
}

export class Calibrator {
  readonly machineId: string;
  private readonly cache: CalibrationCache;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly maxAgeMs: number;

  constructor(options: CalibratorOptions) {
    this.cache = options.cache;
    this.machineId = options.machineId ?? machineId();
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.maxAgeMs = options.maxAgeMs ?? CALIBRATION_MAX_AGE_MS;
  }

  /** A cached record younger than 7 days for this profile, model and machine. */
  fresh(target: RoleSelection): CalibrationRecord | null {
    const record = this.cache.latest({ ...target, machineId: this.machineId });
    if (record === null) return null;
    const age = this.now() - record.measuredAt;
    return age >= 0 && age < this.maxAgeMs ? record : null;
  }

  /** True when the planner role has no fresh calibration. */
  isDue(roles: RoleAssignments): boolean {
    return roles.planner !== null && this.fresh(roles.planner) === null;
  }

  /** Returns the cached calibration, or measures the planner model once (one debited call). */
  async ensure(request: CalibrateRequest): Promise<CalibrationOutcome> {
    const target = request.roles.planner;
    if (target === null) return { status: 'no_planner' };
    if (request.force !== true) {
      const cached = this.fresh(target);
      if (cached !== null) return { status: 'cached', record: cached };
    }
    try {
      return await this.measure(target, request);
    } catch (error) {
      return { status: 'failed', error };
    }
  }

  private async measure(
    target: RoleSelection,
    request: CalibrateRequest,
  ): Promise<CalibrationOutcome> {
    const startedAt = this.monotonic();
    const stream = request.provider.streamStructured({
      purpose: 'calibrate',
      model: target.model,
      messages: CALIBRATION_MESSAGES,
      schemaName: 'verdict_calibrate',
      schema: CalibrationOutputSchema,
      maxOutputTokens: CALIBRATION_MAX_OUTPUT_TOKENS,
      temperature: 0,
      signal: request.signal,
      deadlineMs: request.deadlineMs,
      idleTimeoutMs: request.idleTimeoutMs,
    });
    let text = '';
    let firstChunkAt: number | null = null;
    let lastChunkAt: number | null = null;
    try {
      for await (const chunk of stream.chunks) {
        if (chunk.text.length === 0) continue;
        const at = this.monotonic();
        firstChunkAt ??= at;
        lastChunkAt = at;
        text += chunk.text;
      }
    } finally {
      // Observe `done` even when iteration failed, so its rejection is never unhandled.
      stream.done.catch(() => undefined);
    }
    const { usage } = await stream.done;
    const endedAt = this.monotonic();
    // Only a parsable answer of the expected shape is a measurement: arbitrary text, or usage
    // reported for an empty answer, would cache a throughput for a week.
    if (!isCalibrationAnswer(text)) {
      return {
        status: 'failed',
        error: new Error('Calibration answer was not the expected JSON'),
      };
    }
    const throughput = measureThroughput({
      adapter: request.provider.adapter,
      usage,
      text,
      startedAt,
      firstChunkAt,
      lastChunkAt,
      endedAt,
    });
    if (throughput === null) {
      return { status: 'failed', error: new Error('Calibration produced no measurable output') };
    }
    const record: CalibrationRecord = {
      profileId: target.profileId,
      model: target.model,
      machineId: this.machineId,
      tokensPerSec: throughput.tokensPerSec,
      estimated: throughput.estimated,
      measuredAt: this.now(),
    };
    this.cache.save(record);
    return {
      status: 'measured',
      record,
      latencyMs: Math.max(0, Math.round(endedAt - startedAt)),
      outputTokens: throughput.outputTokens,
      usageReported: usage.outputTokens !== null,
    };
  }
}
