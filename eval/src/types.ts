export const BUG_KINDS = ['page_error', 'server_error', 'broken_link', 'a11y', 'security'] as const;
export type BugKind = (typeof BUG_KINDS)[number];

/** Kinds that only appear in scenario-only manifest entries. */
export const SCENARIO_KINDS = ['connection', 'flaky', 'heal', 'visual', 'schema_mismatch'] as const;
export type ManifestKind = BugKind | (typeof SCENARIO_KINDS)[number];

export interface ExpectedLocation {
  readonly file: string;
  readonly line: number;
}

export interface SeededBug {
  readonly id: string;
  readonly kind: ManifestKind;
  readonly path: string;
  readonly detail: string;
  /** Security entries: the rule that must report the file in `path`. */
  readonly ruleId?: string;
  /** Security entries: 1-based line of the seeded defect. */
  readonly line?: number;
  /** Present on entries that only a scenario run exercises; the default run ignores them. */
  readonly scenario?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Expected source position of a server error; `null` means it has to stay unknown. */
  readonly location?: ExpectedLocation | null;
  readonly expectedSource?: string;
}

export type SignalKind = BugKind | 'connection' | 'other';
export type SignalSource = 'smoke' | 'runner' | 'catalog' | 'llm' | 'other';

/** A failure signal observed in the event stream, attributed to a page path. */
export interface Signal {
  readonly kind: SignalKind;
  readonly path: string;
  readonly text: string;
  readonly source: SignalSource;
  /** The finding behind a finding signal. */
  readonly finding?: FindingFacts;
}

/** What the report needs from a `finding` event. */
export interface FindingFacts {
  readonly source: string;
  readonly ruleId: string | null;
  readonly title: string;
  readonly patchStatus: string;
  readonly confidence: number;
  readonly files: readonly string[];
  readonly observationTexts: readonly string[];
  readonly critic: unknown;
}

export interface FalsePositive {
  readonly kind: SignalKind;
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

/** Per seeded bug report (eval v1). */
export interface BugReport {
  readonly id: string;
  readonly kind: ManifestKind;
  readonly detected: boolean;
  /** Distinct sources of the signals that matched the bug. */
  readonly sources: readonly SignalSource[];
  readonly patchStatus: string | null;
  readonly critic: string | null;
  /** `null` when the bug has no expected location. */
  readonly location: {
    readonly expected: string;
    readonly found: readonly string[];
    readonly ok: boolean;
  } | null;
}

export interface FindingShare {
  readonly total: number;
  readonly bySource: Readonly<Record<string, number>>;
  /** catalog / (catalog + llm); `null` when neither produced a finding. */
  readonly catalogShare: number | null;
}

export interface FixtureResult {
  readonly fixture: string;
  readonly date: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly runStatus: string | null;
  readonly partial: boolean;
  readonly score: Score;
  readonly bugs: readonly BugReport[];
  readonly findings: FindingShare;
  readonly times: RunTimes;
  readonly eventTail: readonly string[];
}
