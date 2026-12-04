export const BUG_KINDS = ['page_error', 'server_error', 'broken_link', 'a11y'] as const;
export type BugKind = (typeof BUG_KINDS)[number];

export interface SeededBug {
  readonly id: string;
  readonly kind: BugKind;
  readonly path: string;
  readonly detail: string;
}

/** A failure signal observed in the event stream, attributed to a page path. */
export interface Signal {
  readonly kind: BugKind | 'other';
  readonly path: string;
  readonly text: string;
}

export interface FalsePositive {
  readonly kind: BugKind | 'other';
  readonly path: string;
  readonly text: string;
}

export interface Score {
  readonly seeded: number;
  readonly detected: readonly string[];
  readonly missed: readonly string[];
  readonly falsePositives: readonly FalsePositive[];
}

export interface RunTimes {
  readonly totalMs: number;
  readonly firstDiagnosticMs: number | null;
  readonly phaseMs: Readonly<Record<string, number>>;
  readonly wallMs: number;
}

export interface FixtureResult {
  readonly fixture: string;
  readonly date: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly runStatus: string | null;
  readonly partial: boolean;
  readonly score: Score;
  readonly times: RunTimes;
  readonly eventTail: readonly string[];
}
