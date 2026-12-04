// A scripted AIProvider for Planner and SpecGenerator unit tests. Like the ProviderGate it debits
// the run's counter before a request "leaves", and a request that cannot be debited is not sent.
import type { LlmCallBudget } from '../../../src/ai/budget.js';
import type { AIProvider, StructuredRequest, StructuredStream } from '../../../src/ai/provider.js';
import { ProviderError, type ProviderErrorCode } from '../../../src/ai/providers/errors.js';
import { createStructuredStream } from '../../../src/ai/providers/structured-stream.js';
import { createRedactor } from '../../../src/security/redactor.js';

export interface ScriptedAnswer {
  readonly chunks: readonly string[];
  /** Fail with this code after the chunks. */
  readonly fail?: ProviderErrorCode;
  /** Awaited before the chunk with this index is emitted. */
  readonly pauseBefore?: { readonly index: number; readonly wait: Promise<void> };
  /**
   * Extra debited HTTP attempts inside this one call before the answer (an adapter that retries
   * internally, for example a structured-output fallback). Each one is debited like a real send.
   */
  readonly extraAttempts?: number;
}

export interface SentRequest {
  readonly request: StructuredRequest<unknown>;
  /** Set when the stream saw its signal abort. */
  aborted: boolean;
}

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

export class ScriptedProvider implements AIProvider {
  readonly adapter = 'openai-compatible' as const;
  readonly origin = 'http://127.0.0.1:9';
  readonly sent: SentRequest[] = [];
  readonly attempts: number[] = [];
  /** Every debited HTTP attempt, internal ones included. */
  httpAttempts = 0;
  private readonly budget: LlmCallBudget;
  private readonly answers: ScriptedAnswer[];

  constructor(budget: LlmCallBudget, answers: readonly ScriptedAnswer[]) {
    this.budget = budget;
    this.answers = [...answers];
  }

  listModels(): Promise<readonly { id: string; cloudBacked: boolean }[]> {
    return Promise.resolve([]);
  }

  streamStructured<T>(request: StructuredRequest<T>): StructuredStream {
    return createStructuredStream(async (emit) => {
      this.attempts.push(this.attempts.length + 1);
      const answer: ScriptedAnswer = this.answers.shift() ?? { chunks: [], fail: 'http_status' };
      for (let extra = 0; extra < (answer.extraAttempts ?? 0); extra += 1) {
        this.budget.debit(request.purpose);
        this.httpAttempts += 1;
      }
      this.budget.debit(request.purpose);
      this.httpAttempts += 1;
      const entry: SentRequest = { request, aborted: false };
      this.sent.push(entry);
      for (const [index, chunk] of answer.chunks.entries()) {
        if (answer.pauseBefore?.index === index) await answer.pauseBefore.wait;
        await tick();
        if (request.signal.aborted) {
          entry.aborted = true;
          throw new ProviderError('aborted', 'aborted');
        }
        emit(chunk);
      }
      await tick();
      if (answer.fail !== undefined) {
        throw new ProviderError(
          answer.fail,
          `scripted ${answer.fail}`,
          answer.fail === 'http_status' ? 500 : null,
        );
      }
      return { inputTokens: 100, outputTokens: 50, generationNs: null };
    });
  }
}

export const SECRET = 'seeded-Secret-Value-9f3c2a71';

export function redactor(): ReturnType<typeof createRedactor> {
  return createRedactor({ dynamicSecrets: [SECRET] });
}

/** Splits text into chunks of `size` characters. */
export function chunked(text: string, size = 30): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}
