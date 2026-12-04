// LlmCallBudget (SPEC §3.2): one counter per run, initialised from `budget.llmCalls` and debited
// before every inference request is sent, calibration and every retry included. A request that
// cannot be debited is not sent; the caller takes its deterministic fallback. Model listing and
// keep-alive requests produce no completion and are not debited.
import type { LlmPurpose } from './provider.js';

export class BudgetExhaustedError extends Error {
  override readonly name = 'BudgetExhaustedError';
  readonly code = 'budget_exhausted';
  readonly purpose: LlmPurpose | null;

  constructor(purpose: LlmPurpose | null, limit: number) {
    super(
      `LLM call budget exhausted (${String(limit)} calls)` +
        (purpose === null ? '' : `; ${purpose} request not sent`),
    );
    this.purpose = purpose;
  }
}

export interface BudgetDebit {
  /** 1-based position of the call within the run. */
  readonly seq: number;
  /** `null` when the request was debited below the purpose-aware layer. */
  readonly purpose: LlmPurpose | null;
}

export class LlmCallBudget {
  readonly limit: number;
  private readonly entries: BudgetDebit[] = [];

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError('The LLM call budget must be a non-negative integer');
    }
    this.limit = limit;
  }

  get used(): number {
    return this.entries.length;
  }

  get remaining(): number {
    return this.limit - this.entries.length;
  }

  /** Debits one call; `false` (and nothing recorded) when the counter is exhausted. */
  tryDebit(purpose: LlmPurpose | null): boolean {
    if (this.remaining <= 0) return false;
    this.entries.push({ seq: this.entries.length + 1, purpose });
    return true;
  }

  /** Debits one call or throws {@link BudgetExhaustedError}. */
  debit(purpose: LlmPurpose | null): void {
    if (!this.tryDebit(purpose)) throw new BudgetExhaustedError(purpose, this.limit);
  }

  /** The calls debited so far, in order. */
  debits(): readonly BudgetDebit[] {
    return [...this.entries];
  }

  /**
   * Analysis slots left once the calls still needed before analysis are set aside (in Quick mode
   * `plan` and `generate`). Calibration and retries come out of these slots; analysis never
   * borrows beyond the counter.
   */
  analysisSlots(reservedAhead: number): number {
    return Math.max(0, this.remaining - Math.max(0, reservedAhead));
  }
}

export type DebitedResult<T> =
  { readonly sent: true; readonly value: T } | { readonly sent: false };

/** Debits, then sends; when the debit fails `send` is never called. */
export async function sendDebited<T>(
  budget: LlmCallBudget,
  purpose: LlmPurpose,
  send: () => Promise<T>,
): Promise<DebitedResult<T>> {
  if (!budget.tryDebit(purpose)) return { sent: false };
  return { sent: true, value: await send() };
}
