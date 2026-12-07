// The probe part of one Deep run (SPEC §4.6, §4.7, §9.7). Once the OriginSet is final it decides
// every origin (managed, pre-authorised, asked, refused) and asks the front end about attached or
// reused loopback origins while the tests keep running. PROBING (after SCANNING) withdraws the
// questions still open after a short grace, builds the probe scope from the in-scope origins,
// runs the probes within the probe sub-budget and reports every candidate as a finding (category
// `security`, source `probe`). A deadline or cancel during PROBING keeps what was reported and
// marks the probes `incomplete`. Authorisations are never stored.

import type { Finding, LogLevel, ProbeSummary, RunMode } from '@verdict/shared';
import type { TestCredentialSource } from '../auth/credentials.js';
import type { LoginSpec } from '../auth/bootstrap.js';
import type { Redactor } from '../security/redactor.js';
import type { AuthoriseProbes, ProbeStage, ProbeSurface } from '../probes/types.js';

/** What the run gives the probe part. */
export interface ProbeRunHost {
  readonly runId: string;
  readonly mode: RunMode;
  /** The mode probes (`BUDGETS[mode].securityProbes`); false: `not_run` with `mode`. */
  readonly enabled: boolean;
  /** Absent: nothing is probed (tests without a stage). */
  readonly stage: ProbeStage | undefined;
  /** The run's work signal: global deadline and cancel. */
  readonly work: AbortSignal;
  /** Origins authorised before the run (`RunOptions.probeOrigins`, normalised, loopback). */
  readonly preAuthorised: readonly string[];
  /** Asks about one attached or reused origin; absent: such origins are not probed. */
  readonly authorise?: AuthoriseProbes;
  /** The current run redactor. */
  redactor(): Redactor;
  /** Milliseconds left before the run's deadline. */
  remainingMs(): number;
  log(level: LogLevel, text: string): void;
  /** Emits and persists one finding with its exchanges as `http_response` evidence. */
  report(finding: Finding, location: string): void;
}

/** The run's origins once the OriginSet is final, by how each was reached. */
export interface ProbeOriginsInput {
  /** The final OriginSet, normalised. */
  readonly runOrigins: readonly string[];
  /** Started by this run from a trusted workspace and `up`. */
  readonly managed: readonly string[];
  /** The attach URL's origin. */
  readonly attached: readonly string[];
  /** Services found already running and reused. */
  readonly reused: readonly string[];
  /** Host name -> verified address (SPEC §4.6). */
  readonly hostPins: Readonly<Record<string, string>>;
  /** Estimated milliseconds until PROBING starts (sent as `answerByMs`). */
  readonly answerByMs?: number;
}

/** What PROBING needs. */
export interface ProbePhaseInput {
  readonly surface: ProbeSurface;
  readonly appStarted: boolean;
  /** The PROBING sub-budget, already capped by the time left. */
  readonly phaseMs: number;
  readonly loginSpec: LoginSpec | null;
  readonly credentials: TestCredentialSource | null;
}

export class ProbeRun {
  constructor(readonly host: ProbeRunHost) {}

  /** Records each origin's decision and asks about attached or reused loopback origins. */
  readonly originsFinal: (input: ProbeOriginsInput) => void = () => {
    throw new Error('ProbeRun.originsFinal is not implemented');
  };

  /** Runs PROBING; resolves when the probes ended (completed, stopped or not run). */
  readonly probe: (input: ProbePhaseInput) => Promise<void> = () =>
    Promise.reject(new Error('ProbeRun.probe is not implemented'));

  /** The probe summary for `ScannerSummary.probes`; `not_run` with a reason when none ran. */
  summary(): ProbeSummary {
    throw new Error('ProbeRun.summary is not implemented');
  }

  /** Settles every open authorisation question as declined; call when the run ends. */
  finish(): void {
    throw new Error('ProbeRun.finish is not implemented');
  }
}
