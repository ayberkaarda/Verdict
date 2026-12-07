import type {
  AuditNotRunReason,
  AuditPackageManager,
  AuditSummary,
  FindingVerification,
  ScannerSummary,
} from '../engine/audit-types';
import type { FindingInfo, Severity } from '../engine/history-types';
import type { ScoreBreakdown, ScoreWeights } from '@verdict/shared';
import type { FindingSummary, HealthScore, RunMode } from '../engine/run-events';
import type { RunState } from '../engine/run-state';
import { modeInfo } from './modes';

/**
 * The security side of a run (SPEC §6, §7; DESIGN.md "Phase 5"): the rows of the security list,
 * what the scorer's breakdown says each one did to the score, the dependency audit's state and
 * the words the screens use for them. Nothing here recomputes the score: the scorer's breakdown
 * is displayed as recorded. Pure, so it is tested without a DOM.
 */

/**
 * The confidence bar SPEC §7 states for LLM-verified findings. Display only (the meter tick and
 * the list's dimmed confidence): whether a finding counted comes from the scorer's breakdown.
 */
export const VERIFY_THRESHOLD = 0.8;

/** Lines of context on each side that the analyzer model reads when it verifies a finding. */
export const VERIFY_CONTEXT_LINES = 30;

/** One code line of a finding's excerpt (renderer extra). */
export interface CodeExcerpt {
  /** Number of the first line. */
  startLine: number;
  lines: readonly string[];
  /** The flagged line's number. */
  flaggedLine: number;
}

/** One checked response header (renderer extra). */
export interface HeaderRow {
  name: string;
  state: 'present' | 'missing' | 'not_checked';
  /** The value when present (redacted, shortened). */
  value?: string | undefined;
  /** The header this finding is about. */
  flagged?: boolean | undefined;
}

/**
 * A stored security finding. The contract carries the finding itself; the optional fields are
 * evidence extras the preview fixture sends (the engine stores no source excerpt or header list
 * yet), and the detail panel words itself without them. Verification is shown only from what the
 * engine records: the stored confidence and the verifier's observation.
 */
export type SecurityFindingInfo = FindingInfo & {
  excerpt?: CodeExcerpt | undefined;
  responseHeaders?: { request: string; rows: readonly HeaderRow[] } | undefined;
  /** A suggested fix in code, shown under the recommendation. */
  fix?: string | undefined;
  /** Dependency advisories: the first fixed version (`4.17.21`). */
  fixedIn?: string | undefined;
};

export type TargetKind = 'file' | 'url' | 'package';
export type SecuritySource = 'sast' | 'crawl' | 'audit' | 'probe';

export const SOURCE_TAG: Readonly<Record<SecuritySource, string>> = {
  sast: 'SAST',
  crawl: 'crawl response',
  audit: 'dependency audit',
  probe: 'Probe',
};

/**
 * What a row did to the security sub-score, as the scorer's breakdown records it:
 * - `charged`: the row carries its rule and target's penalty;
 * - `covered`: its rule and target were charged once, on another row;
 * - `not_counted`: the scorer charged nothing for it;
 * - `unknown`: the run's score carries no breakdown (stored before it was recorded, or not yet
 *   scored), so nothing is attributed.
 */
export type ScoreShare =
  | { kind: 'charged'; penalty: number }
  | { kind: 'covered' }
  | { kind: 'not_counted' }
  | { kind: 'unknown' };

/** Where the run's stored findings stand: the list is complete only once `ready`. */
export type FindingsLoad =
  { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

/** One row of the security list. */
export interface SecurityRow {
  id: string;
  severity: Severity;
  title: string;
  ruleId: string;
  /** The scorer's target (file path, URL or package), as stored. */
  target: string;
  /** Path or URL, without the position. */
  path: string;
  /** `:48:7` for a file target, empty otherwise; never cut. */
  position: string;
  kind: TargetKind;
  source: SecuritySource;
  /** The stored confidence (after verification, when a model verified it); null when unknown. */
  confidence: number | null;
  verification: FindingVerification;
  share: ScoreShare;
  /** The stored finding, once loaded. */
  info?: SecurityFindingInfo | undefined;
}

/** A finding the security section lists: category `security` (a11y scanner findings are not). */
export function isSecurityFinding(finding: {
  category?: string | undefined;
  source?: string | undefined;
}): boolean {
  return finding.category === 'security';
}

const POSITION = /^(.*?)(:\d+(?::\d+)?)$/;

/** Splits `apps/api/x.ts:48:7` into path and `:48:7`; URLs and packages keep no position. */
export function splitTarget(display: string): { path: string; position: string; kind: TargetKind } {
  if (/^https?:\/\//i.test(display)) {
    return { path: display, position: '', kind: 'url' };
  }
  const match = POSITION.exec(display);
  if (match?.[1] !== undefined && match[2] !== undefined && match[1] !== '') {
    return { path: match[1], position: match[2], kind: 'file' };
  }
  return { path: display, position: '', kind: 'file' };
}

export function sourceOf(ruleId: string, target: string, source?: string): SecuritySource {
  if (source === 'probe' || ruleId.startsWith('probe.')) {
    return 'probe';
  }
  if (ruleId.startsWith('deps.')) {
    return 'audit';
  }
  if (ruleId.startsWith('headers.') || /^https?:\/\//i.test(target)) {
    return 'crawl';
  }
  return 'sast';
}

const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

type UnsharedRow = Omit<SecurityRow, 'share'>;

/**
 * The run's security findings, most severe first, then in reported order. Stored findings win
 * (they carry verification, files and text); events fill in what the store has not returned yet.
 * What each row did to the score comes from the scorer's breakdown in `score`: every counted rule
 * and target is shown on the first listed row with that rule, target and severity whose
 * verification is deterministic or LLM-confirmed, and further such rows are `covered`.
 */
export function securityRows(
  events: readonly FindingSummary[],
  stored: readonly SecurityFindingInfo[] | undefined,
  score: HealthScore | null = null,
): SecurityRow[] {
  const storedById = new Map((stored ?? []).map((finding) => [finding.id, finding]));
  const seen = new Set<string>();
  const entries: { row: UnsharedRow; index: number }[] = [];
  const add = (row: UnsharedRow) => {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      entries.push({ row, index: entries.length });
    }
  };
  const eventById = new Map(events.map((finding) => [finding.id, finding]));
  for (const info of stored ?? []) {
    if (isSecurityFinding(info)) {
      add(rowOf(info, eventById.get(info.id)));
    }
  }
  for (const event of events) {
    if (isSecurityFinding(event) && !storedById.has(event.id)) {
      add(rowFromEvent(event));
    }
  }
  entries.sort(
    (a, b) => SEVERITY_RANK[a.row.severity] - SEVERITY_RANK[b.row.severity] || a.index - b.index,
  );
  return attribute(
    entries.map(({ row }) => row),
    score?.breakdown,
  );
}

function scoreKey(ruleId: string, target: string, severity: Severity): string {
  return JSON.stringify([ruleId, target, severity]);
}

function attribute(
  rows: readonly UnsharedRow[],
  breakdown: ScoreBreakdown | undefined,
): SecurityRow[] {
  if (breakdown === undefined) {
    return rows.map((row) => ({ ...row, share: { kind: 'unknown' } }));
  }
  const open = new Map<string, number>();
  for (const entry of breakdown.security?.counted ?? []) {
    open.set(scoreKey(entry.ruleId, entry.target, entry.severity), entry.penalty);
  }
  const charged = new Set<string>();
  return rows.map((row) => {
    const key = scoreKey(row.ruleId, row.target, row.severity);
    const penalty = open.get(key);
    const verified = row.verification === 'deterministic' || row.verification === 'llm_confirmed';
    if (penalty === undefined || !verified) {
      return { ...row, share: { kind: 'not_counted' } };
    }
    if (charged.has(key)) {
      return { ...row, share: { kind: 'covered' } };
    }
    charged.add(key);
    return { ...row, share: { kind: 'charged', penalty } };
  });
}

/** `lodash · pnpm-lock.yaml`: the advisory's package and the lockfile it was found in. */
function packageTarget(name: string, lockfile: string | undefined): string {
  return lockfile === undefined || lockfile === name ? name : `${name} · ${lockfile}`;
}

function rowOf(info: SecurityFindingInfo, event: FindingSummary | undefined): UnsharedRow {
  const verification = info.verification ?? event?.verification ?? 'unverified';
  const ruleId = info.ruleId ?? event?.ruleId ?? 'unknown';
  const target = info.target ?? event?.target ?? '';
  const display = info.files[0] ?? event?.location ?? info.target ?? info.pageUrl ?? '';
  const split = ruleId.startsWith('deps.')
    ? {
        path: packageTarget(target === '' ? display : target, info.files[0]),
        position: '',
        kind: 'package' as const,
      }
    : splitTarget(display === 'unknown' ? target : display);
  return {
    id: info.id,
    severity: info.severity,
    title: info.title,
    ruleId,
    target,
    ...split,
    source: sourceOf(ruleId, split.path, info.source),
    confidence: info.confidence,
    verification,
    info,
  };
}

function rowFromEvent(event: FindingSummary): UnsharedRow {
  const verification = event.verification ?? 'unverified';
  const ruleId = event.ruleId ?? 'unknown';
  const target = event.target ?? '';
  const display =
    event.location !== undefined && event.location !== 'unknown' ? event.location : target;
  const split = ruleId.startsWith('deps.')
    ? { path: target === '' ? display : target, position: '', kind: 'package' as const }
    : splitTarget(display);
  return {
    id: event.id,
    severity: event.severity,
    title: event.title,
    ruleId,
    target,
    ...split,
    source: sourceOf(ruleId, split.path, event.source),
    confidence: event.confidence ?? null,
    verification,
  };
}

/** Whether a row counted toward the score: true, false, or null when the run did not record it. */
export function rowCounted(row: SecurityRow): boolean | null {
  switch (row.share.kind) {
    case 'charged':
    case 'covered':
      return true;
    case 'not_counted':
      return false;
    case 'unknown':
      return null;
  }
}

/**
 * The state filter. `open` (the default) lists every finding except the ones verification
 * rejected; `rejected` is the opt-in for those. `counted` follows the scorer's breakdown;
 * `unverified` and `rejected` follow the recorded verification state.
 */
export type StateFilter = 'open' | 'counted' | 'unverified' | 'rejected';
export type SeverityFilter = 'all' | Severity;
/** The Source group (Phase 6): dependency advisories are listed under All only. */
export type SourceFilter = 'all' | 'sast' | 'crawl' | 'probe';

export function filterRows(
  rows: readonly SecurityRow[],
  filter: {
    severity: SeverityFilter;
    state: StateFilter;
    query: string;
    source?: SourceFilter | undefined;
  },
): SecurityRow[] {
  const query = filter.query.trim().toLowerCase();
  const source = filter.source ?? 'all';
  return rows.filter(
    (row) =>
      (source === 'all' || row.source === source) &&
      (filter.severity === 'all' || row.severity === filter.severity) &&
      matchesState(row, filter.state) &&
      (query === '' ||
        row.ruleId.toLowerCase().includes(query) ||
        `${row.path}${row.position}`.toLowerCase().includes(query) ||
        row.title.toLowerCase().includes(query)),
  );
}

function matchesState(row: SecurityRow, state: StateFilter): boolean {
  switch (state) {
    case 'open':
      return row.verification !== 'llm_rejected';
    case 'counted':
      return rowCounted(row) === true;
    case 'unverified':
      return row.verification === 'unverified';
    case 'rejected':
      return row.verification === 'llm_rejected';
  }
}

/** The row the detail shows: the picked one if the filters still list it, else the first listed. */
export function resolveSelection(
  shown: readonly SecurityRow[],
  picked: string | null,
): SecurityRow | null {
  return shown.find((row) => row.id === picked) ?? shown[0] ?? null;
}

export interface SecurityCounts {
  total: number;
  /** Rows per source, for the Source chips. */
  source: Record<SecuritySource, number>;
  /** Every finding except the rejected ones (the default filter). */
  open: number;
  severity: Record<Severity, number>;
  /** Rows that counted, per the breakdown; null when the run recorded none. */
  counted: number | null;
  unverified: number;
  rejected: number;
}

export function securityCounts(rows: readonly SecurityRow[]): SecurityCounts {
  const counts: SecurityCounts = {
    total: rows.length,
    source: { sast: 0, crawl: 0, audit: 0, probe: 0 },
    open: 0,
    severity: { critical: 0, high: 0, medium: 0, low: 0 },
    counted: 0,
    unverified: 0,
    rejected: 0,
  };
  let unknown = false;
  for (const row of rows) {
    counts.severity[row.severity] += 1;
    counts.source[row.source] += 1;
    if (row.verification === 'llm_rejected') {
      counts.rejected += 1;
    } else {
      counts.open += 1;
    }
    if (row.verification === 'unverified') {
      counts.unverified += 1;
    }
    const counted = rowCounted(row);
    if (counted === null) {
      unknown = true;
    } else if (counted && counts.counted !== null) {
      counts.counted += 1;
    }
  }
  if (unknown) {
    counts.counted = null;
  }
  return counts;
}

export interface PenaltyLine {
  severity: Severity;
  /** Counted rule-and-target pairs of this severity. */
  count: number;
  /** The penalty the scorer charged each of them. */
  weight: number;
  total: number;
}

/**
 * The penalty table of "How this score is built", grouped from the scorer's counted entries;
 * null when the score carries no security breakdown. `penalty` is the scorer's (capped) penalty.
 */
export function penaltyLines(
  score: HealthScore | null,
): { lines: PenaltyLine[]; penalty: number; pairs: number } | null {
  const security = score?.breakdown?.security;
  if (security === undefined) {
    return null;
  }
  const lines: PenaltyLine[] = [];
  for (const severity of Object.keys(SEVERITY_RANK) as Severity[]) {
    const entries = security.counted.filter((entry) => entry.severity === severity);
    const first = entries[0];
    if (first === undefined) {
      continue;
    }
    lines.push({
      severity,
      count: entries.length,
      weight: first.penalty,
      total: entries.reduce((sum, entry) => sum + entry.penalty, 0),
    });
  }
  return { lines, penalty: security.penalty, pairs: security.counted.length };
}

/** The scorer's penalty, or (without a breakdown) the complement of the stored sub-score. */
export function securityPenalty(score: HealthScore | null): number | null {
  const recorded = score?.breakdown?.security;
  if (recorded?.completed === true) {
    return recorded.penalty;
  }
  const value = score?.security ?? null;
  return value === null ? null : 1 - value;
}

/**
 * High or critical findings the scorer saw unverified (no model, no calls or no time left): the
 * sub-score is marked partial. The count, or null when the breakdown does not mark it partial.
 */
export function partialSecurity(score: HealthScore | null): number | null {
  const security = score?.breakdown?.security;
  return security?.partial === true && security.unverifiedHigh > 0 ? security.unverifiedHigh : null;
}

/**
 * PROBING started but did not finish, so the scorer marked security partial (SPEC §7). Read from
 * the breakdown only; `false` when it does not say so (probes that did not run never set it).
 */
export function probesIncomplete(score: HealthScore | null): boolean {
  const security = score?.breakdown?.security;
  return security?.partial === true && security.probesIncomplete === true;
}

/** Whether the scorer marked the security sub-score partial, for whatever recorded reason. */
export function securityMarkedPartial(score: HealthScore | null): boolean {
  return score?.breakdown?.security?.partial === true;
}

/** `2 findings could not be verified`. */
export function partialText(count: number): string {
  return `${String(count)} high or critical ${count === 1 ? 'finding' : 'findings'} could not be verified`;
}

/** `0.74`. */
export function fixed2(value: number): string {
  return value.toFixed(2);
}

/** `−0.40` with a real minus sign, or `±0.00`. */
export function impactText(impact: number): string {
  return impact > 0 ? `−${fixed2(impact)}` : '±0.00';
}

/** The verifier's recorded observation (`Verifier (vulnerable): …`), when a model verified it. */
export function verifierObservation(info: SecurityFindingInfo | undefined): string | null {
  const observation = info?.observations.find((entry) => entry.text.startsWith('Verifier ('));
  return observation?.text ?? null;
}

// The scanner as a whole -------------------------------------------------------------------

/** Rule families the SAST walk checks; headers and dependency advisories add one each. */
const SAST_FAMILIES = ['secrets', 'code', 'sql', 'exec', 'xss', 'cors'] as const;

export function ruleFamilies(scanner: ScannerSummary): number {
  return (
    (scanner.sast.status === 'not_run' ? 0 : SAST_FAMILIES.length) +
    (scanner.headers.status === 'not_run' ? 0 : 1) +
    (scanner.audit.status === 'completed' ? 1 : 0)
  );
}

const SCANNER_REASON: Readonly<Record<NonNullable<ScannerSummary['reason']>, string>> = {
  quick_mode: 'Not part of Quick mode',
  no_project_folder: 'No project folder to scan: the run attached without one',
  app_not_started: 'The app did not start, so no response headers were checked',
  cancelled: 'The run was cancelled before the scan finished',
  deadline: 'The run’s time ran out before the scan finished',
};

/** What the Health panel's Security row shows. */
export type SecurityState =
  | { kind: 'scored'; value: number }
  | { kind: 'scanning'; progress: number | null; note: string }
  | { kind: 'na'; reason: string; warn: boolean; detail?: string | undefined };

/**
 * The Security row of the Health panel: scored, scanning, or n/a with the reason. `findings` is
 * the number of security findings the run reported, or null while they are not known.
 */
export function securityState(run: RunState, now: number, findings: number | null): SecurityState {
  const value = run.score?.security ?? null;
  if (value !== null) {
    return { kind: 'scored', value };
  }
  const scanner = run.summary?.scanner;
  if (run.mode === 'quick' || scanner?.reason === 'quick_mode') {
    return { kind: 'na', reason: SCANNER_REASON.quick_mode, warn: false };
  }
  if (run.status === 'running') {
    const phase = run.phases.scanning;
    const budget = modeInfo(run.mode).scanMs;
    if (phase?.status === 'active' && phase.startedMs !== undefined && budget > 0) {
      const spent = Math.max(0, now - run.startedAt - phase.startedMs);
      return {
        kind: 'scanning',
        progress: Math.min(1, spent / budget),
        note: 'Scanning source files and crawl responses',
      };
    }
    return {
      kind: 'scanning',
      progress: null,
      note: 'Scans the project folder in the background',
    };
  }
  if (scanner === undefined) {
    return { kind: 'na', reason: 'This run stored no scanner record', warn: false };
  }
  if (scanner.status === 'incomplete') {
    const listed =
      findings === null
        ? undefined
        : findings === 0
          ? 'Nothing it reported is scored'
          : `The ${String(findings)} ${findings === 1 ? 'finding' : 'findings'} it reported are listed, not scored`;
    return {
      kind: 'na',
      reason: `Scanner did not complete: ${incompleteReason(scanner)}`,
      warn: true,
      detail: listed,
    };
  }
  if (scanner.status === 'completed') {
    // A completed scan whose score is n/a: the stored score predates it or was not recorded.
    return { kind: 'na', reason: 'The stored score has no security sub-score', warn: false };
  }
  return {
    kind: 'na',
    reason:
      scanner.reason === undefined
        ? 'The scanner did not run'
        : `Scanner did not run: ${SCANNER_REASON[scanner.reason].replace(/^./, (c) => c.toLowerCase())}`,
    warn: true,
  };
}

/** Why the scan did not complete, from the recorded summary only. */
function incompleteReason(scanner: ScannerSummary): string {
  const files = scanner.sast.filesScanned;
  const after = `${files.toLocaleString('en-US')} ${files === 1 ? 'file' : 'files'}`;
  if (scanner.sast.limitHit !== undefined) {
    return `the walk reached its ${scanner.sast.limitHit === 'files' ? 'file-count' : 'size'} cap after ${after}`;
  }
  if (scanner.reason === 'cancelled') {
    return `the run was cancelled after ${after}`;
  }
  if (scanner.reason === 'deadline') {
    return `the run’s time ran out after ${after}`;
  }
  return `no reason was recorded (${after} scanned)`;
}

/**
 * Why findings stayed unverified, for the summary strip; null when the run recorded nothing to
 * say why (a stored run keeps no model record).
 */
export function unverifiedReason(run: RunState): string | null {
  const llm = run.llm;
  if (llm === null) {
    return null;
  }
  if (llm.status === 'disabled') {
    return 'no analyzer model';
  }
  if (llm.status === 'unavailable') {
    return 'the model provider could not be used';
  }
  const limit = modeInfo(run.mode).llmCalls;
  const used = Object.values(llm.calls ?? {}).reduce((sum, calls) => sum + calls, 0);
  if (used >= limit) {
    return `model calls used up (${String(used)} of ${String(limit)})`;
  }
  return null;
}

// Weights -----------------------------------------------------------------------------------

export interface WeightSegment {
  key: keyof ScoreWeights;
  label: string;
  /** The scorer's base weight; the segment's width. */
  base: number;
  value: number | null;
  /** The weight the scorer used after renormalisation; null when the sub-score took no part. */
  effective: number | null;
}

const WEIGHT_LABEL: Readonly<Record<keyof ScoreWeights, string>> = {
  functional: 'Functional',
  stability: 'Stability',
  a11y: 'A11y',
  security: 'Security',
};

/**
 * The weights behind the overall score, exactly as the scorer reports them in its breakdown;
 * null when the score carries none (nothing is reconstructed from the mode).
 */
export function weightSegments(score: HealthScore | null): WeightSegment[] | null {
  const breakdown = score?.breakdown;
  if (score === null || breakdown === undefined) {
    return null;
  }
  const segments: WeightSegment[] = [];
  for (const key of Object.keys(WEIGHT_LABEL) as (keyof ScoreWeights)[]) {
    const base = breakdown.baseWeights[key];
    if (base === null) {
      continue;
    }
    segments.push({
      key,
      label: WEIGHT_LABEL[key],
      base,
      value: score[key],
      effective: breakdown.weights[key],
    });
  }
  return segments;
}

/** The sum of the base weights the scorer kept, i.e. what they were divided by; null when n/a. */
export function keptWeight(score: HealthScore | null): number | null {
  const segments = weightSegments(score);
  if (segments === null || segments.every((segment) => segment.effective === null)) {
    return null;
  }
  return segments
    .filter((segment) => segment.effective !== null)
    .reduce((sum, segment) => sum + segment.base, 0);
}

// Dependency audit --------------------------------------------------------------------------

export type AuditBlockKind =
  'ran' | 'no_consent' | 'registry_changed' | 'quick' | 'attach' | 'failed' | 'not_run' | 'unknown';

export interface AuditBlockState {
  kind: AuditBlockKind;
  /** The chip: `3 advisories`, `Not run` or `Did not complete`. */
  chip: string;
  title: string;
  body: string;
  /** Offers the consent dialog. */
  action?: 'enable' | 'review' | undefined;
  /** The fixed command (`pnpm audit --json`). */
  command: string;
}

export function auditCommand(pm: AuditPackageManager | null | undefined): string {
  return `${pm ?? 'pnpm'} audit --json`;
}

const OTHER_REASON: Readonly<
  Partial<Record<AuditNotRunReason, { title: string; body: (command: string) => string }>>
> = {
  registry_unresolved: {
    title: 'Not run: the registry could not be resolved',
    body: () =>
      'Verdict reads the registry from the environment and .npmrc before every audit. It could not resolve one, so nothing was sent.',
  },
  no_lockfile: {
    title: 'Not run: the project has no lockfile',
    body: () =>
      'The audit reads pnpm-lock.yaml, package-lock.json or yarn.lock at the workspace root. Install dependencies once so the lockfile exists.',
  },
  unsupported_package_manager: {
    title: 'Not run: this package manager has no supported audit',
    body: () =>
      'Yarn Berry and bun are not audited. npm, pnpm and Yarn classic are. Nothing was sent.',
  },
  cancelled: {
    title: 'Not run: the run was cancelled',
    body: () => 'The run was cancelled before the audit produced a result. No result was used.',
  },
  deadline: {
    title: 'Not run: the run’s time ran out',
    body: () =>
      'The run reached its deadline before the audit produced a result. No result was used.',
  },
  timeout: {
    title: 'Not run: the audit timed out',
    body: (command) => `${command} produced no result within its time limit. No result was used.`,
  },
};

/** The dependency audit block: one of six states, or a plainly worded other reason. */
export function auditBlockState(
  scanner: ScannerSummary | undefined,
  run: { mode: RunMode; attach: boolean },
): AuditBlockState {
  const audit: AuditSummary | undefined = scanner?.audit;
  const command = auditCommand(audit?.packageManager);
  if (audit === undefined) {
    if (run.mode === 'quick') {
      return quickState(command);
    }
    return {
      kind: 'unknown',
      chip: 'Not recorded',
      title: 'No audit record for this run',
      body: 'This run was stored before Verdict recorded the dependency audit.',
      command,
    };
  }
  if (audit.status === 'completed') {
    const advisories = audit.advisories ?? 0;
    return {
      kind: 'ran',
      chip: `${advisories.toLocaleString('en-US')} ${advisories === 1 ? 'advisory' : 'advisories'}`,
      title: '',
      body: '',
      command,
    };
  }
  if (audit.status === 'failed') {
    return {
      kind: 'failed',
      chip: 'Did not complete',
      title: 'Did not complete: the audit failed',
      body:
        audit.message === undefined
          ? `${command} failed without a recorded reason. No result was used.`
          : `${command} ${audit.message}. No result was used.`,
      command,
    };
  }
  switch (audit.reason) {
    case 'no_consent':
      return {
        kind: 'no_consent',
        chip: 'Not run',
        title: 'Not run: dependency audit is off for this project',
        body: 'Auditing sends your dependency names and versions to the package registry, so Verdict asks first. Nothing was sent.',
        action: 'enable',
        command,
      };
    case 'registry_changed':
      return {
        kind: 'registry_changed',
        chip: 'Not run',
        title: 'Not run: the registry changed since you allowed the audit',
        body: 'Consent is tied to one registry origin. The project now resolves a different one, so Verdict did not run the audit and will ask again.',
        action: 'review',
        command,
      };
    case 'quick_mode':
      return quickState(command);
    case 'untrusted':
    case 'no_project_folder':
      return {
        kind: 'attach',
        chip: 'Not run',
        title: 'Not run: needs a trusted workspace',
        body: `The audit runs ${command} in the project folder. Attached runs never execute project commands.`,
        command,
      };
    default: {
      const other = audit.reason === undefined ? undefined : OTHER_REASON[audit.reason];
      return {
        kind: 'not_run',
        chip: 'Not run',
        title: other?.title ?? 'Not run',
        body: other?.body(command) ?? 'The audit did not run in this run. Nothing was sent.',
        command,
      };
    }
  }
}

function quickState(command: string): AuditBlockState {
  return {
    kind: 'quick',
    chip: 'Not run',
    title: 'Not run: Quick mode has no scanner',
    body: 'Dependency audit runs with the scanner in Standard and Deep runs.',
    command,
  };
}

/** `dependency audit no consent`, for the findings panel header. */
export function auditShortState(state: AuditBlockState): string {
  switch (state.kind) {
    case 'ran':
      return `dependency audit ${state.chip}`;
    case 'no_consent':
      return 'dependency audit no consent';
    case 'registry_changed':
      return 'dependency audit registry changed';
    case 'failed':
      return 'dependency audit did not complete';
    case 'quick':
    case 'attach':
    case 'not_run':
      return 'dependency audit not run';
    case 'unknown':
      return 'dependency audit not recorded';
  }
}

/** `Dependency audit not run · no consent` for the Health panel, or null when it ran. */
export function auditHealthNote(scanner: ScannerSummary | undefined): string | null {
  const audit = scanner?.audit;
  if (audit === undefined || audit.status === 'completed') {
    return null;
  }
  if (audit.status === 'failed') {
    return 'Dependency audit did not complete';
  }
  return `Dependency audit not run · ${(audit.reason ?? 'not run').replace(/_/g, ' ')}`;
}
