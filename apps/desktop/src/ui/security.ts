import type {
  AuditNotRunReason,
  AuditPackageManager,
  AuditSummary,
  FindingVerification,
  ScannerSummary,
} from '../engine/audit-types';
import type { FindingInfo, Severity } from '../engine/history-types';
import type { FindingSummary, HealthScore, RunMode } from '../engine/run-events';
import type { RunState } from '../engine/run-state';
import { clock } from './format';
import { modeInfo } from './modes';

/**
 * The security side of a run (SPEC §6, §7; DESIGN.md "Phase 5"): which findings count toward the
 * security sub-score, the penalty they add, the dependency audit's state and the words the
 * screens use for them. Pure, so it is tested without a DOM.
 */

/** Verified confidence at or above this counts (SPEC §7). */
export const VERIFY_THRESHOLD = 0.8;

/** Lines of context on each side that the analyzer model reads when it verifies a finding. */
export const VERIFY_CONTEXT_LINES = 30;

/** Penalty per counted finding (SPEC §7): security = 1 − min(1, Σ). */
export const PENALTY: Readonly<Record<Severity, number>> = {
  critical: 0.4,
  high: 0.2,
  medium: 0.05,
  low: 0.01,
};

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
 * renderer extras the preview fixture sends (the engine stores no source excerpt or header list
 * yet), and the detail panel words itself without them.
 */
export type SecurityFindingInfo = FindingInfo & {
  /** The scanner's own confidence before verification (stored `confidence` is the verified one). */
  scannerConfidence?: number | undefined;
  /** The model that verified it and how much context it read. */
  verifiedBy?: { model: string; contextLines: number } | undefined;
  /** The verifier's verdict sentence. */
  rationale?: string | undefined;
  excerpt?: CodeExcerpt | undefined;
  responseHeaders?: { request: string; rows: readonly HeaderRow[] } | undefined;
  /** A suggested fix in code, shown under the recommendation. */
  fix?: string | undefined;
  /** Dependency advisories: the first fixed version (`4.17.21`). */
  fixedIn?: string | undefined;
};

export type TargetKind = 'file' | 'url' | 'package';
export type SecuritySource = 'sast' | 'crawl' | 'audit';

export const SOURCE_TAG: Readonly<Record<SecuritySource, string>> = {
  sast: 'SAST',
  crawl: 'crawl response',
  audit: 'dependency audit',
};

/** One row of the security list. */
export interface SecurityRow {
  id: string;
  severity: Severity;
  title: string;
  ruleId: string;
  /** Path or URL, without the position. */
  path: string;
  /** `:48:7` for a file target, empty otherwise; never cut. */
  position: string;
  kind: TargetKind;
  source: SecuritySource;
  /** The scanner's confidence, shown in the list. */
  confidence: number;
  /** The model's confidence, when a model verified or rejected it. */
  verifiedConfidence: number | null;
  verification: FindingVerification;
  /** Lowers the security sub-score (deterministic, or LLM-verified at ≥ 0.80). */
  counted: boolean;
  /** What this row takes off the sub-score: 0 unless counted and first for its rule and target. */
  impact: number;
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

/** Whether a finding counts toward the security sub-score (SPEC §7). */
export function countsTowardScore(
  verification: FindingVerification | null | undefined,
  confidence: number,
): boolean {
  if (verification === 'deterministic') {
    return true;
  }
  return verification === 'llm_confirmed' && confidence >= VERIFY_THRESHOLD;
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

export function sourceOf(ruleId: string, target: string): SecuritySource {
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

/**
 * The run's security findings, most severe first, then in reported order. Stored findings win
 * (they carry verification, files and text); events fill in what the store has not returned yet.
 * Each rule and target counts once: only its first counted row carries the penalty.
 */
export function securityRows(
  events: readonly FindingSummary[],
  stored: readonly SecurityFindingInfo[] | undefined,
): SecurityRow[] {
  const storedById = new Map((stored ?? []).map((finding) => [finding.id, finding]));
  const seen = new Set<string>();
  const entries: { row: Omit<SecurityRow, 'impact'>; index: number }[] = [];
  const add = (row: Omit<SecurityRow, 'impact'>) => {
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
  const charged = new Set<string>();
  return entries.map(({ row }) => {
    const key = `${row.ruleId}\u0000${row.path}`;
    const first = row.counted && !charged.has(key);
    if (first) {
      charged.add(key);
    }
    return { ...row, impact: first ? PENALTY[row.severity] : 0 };
  });
}

/** `lodash · pnpm-lock.yaml`: the advisory's package and the lockfile it was found in. */
function packageTarget(name: string, lockfile: string | undefined): string {
  return lockfile === undefined || lockfile === name ? name : `${name} · ${lockfile}`;
}

function rowOf(
  info: SecurityFindingInfo,
  event: FindingSummary | undefined,
): Omit<SecurityRow, 'impact'> {
  const verification = info.verification ?? event?.verification ?? 'unverified';
  const ruleId = info.ruleId ?? event?.ruleId ?? 'unknown';
  const display = info.files[0] ?? event?.location ?? info.target ?? info.pageUrl ?? '';
  const split = ruleId.startsWith('deps.')
    ? {
        path: packageTarget(info.target ?? display, info.files[0]),
        position: '',
        kind: 'package' as const,
      }
    : splitTarget(display === 'unknown' ? (info.target ?? '') : display);
  const verified = verification === 'llm_confirmed' || verification === 'llm_rejected';
  return {
    id: info.id,
    severity: info.severity,
    title: info.title,
    ruleId,
    ...split,
    source: sourceOf(ruleId, split.path),
    confidence: verified ? (info.scannerConfidence ?? info.confidence) : info.confidence,
    verifiedConfidence: verified ? info.confidence : null,
    verification,
    counted: countsTowardScore(verification, info.confidence),
    info,
  };
}

function rowFromEvent(event: FindingSummary): Omit<SecurityRow, 'impact'> {
  const verification = event.verification ?? 'unverified';
  const ruleId = event.ruleId ?? 'unknown';
  const confidence = event.confidence ?? 1;
  const display =
    event.location !== undefined && event.location !== 'unknown'
      ? event.location
      : (event.target ?? '');
  const split = ruleId.startsWith('deps.')
    ? { path: event.target ?? display, position: '', kind: 'package' as const }
    : splitTarget(display);
  const verified = verification === 'llm_confirmed' || verification === 'llm_rejected';
  return {
    id: event.id,
    severity: event.severity,
    title: event.title,
    ruleId,
    ...split,
    source: sourceOf(ruleId, split.path),
    confidence,
    verifiedConfidence: verified ? confidence : null,
    verification,
    counted: countsTowardScore(verification, confidence),
  };
}

/** The verification bucket a row falls in, for the filter chips. */
export type StateFilter = 'any' | 'counted' | 'unverified' | 'rejected';
export type SeverityFilter = 'all' | Severity;

export function stateOf(row: SecurityRow): Exclude<StateFilter, 'any'> {
  if (row.counted) {
    return 'counted';
  }
  return row.verification === 'llm_rejected' ? 'rejected' : 'unverified';
}

export function filterRows(
  rows: readonly SecurityRow[],
  filter: { severity: SeverityFilter; state: StateFilter; query: string },
): SecurityRow[] {
  const query = filter.query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      (filter.severity === 'all' || row.severity === filter.severity) &&
      (filter.state === 'any' || stateOf(row) === filter.state) &&
      (query === '' ||
        row.ruleId.toLowerCase().includes(query) ||
        `${row.path}${row.position}`.toLowerCase().includes(query) ||
        row.title.toLowerCase().includes(query)),
  );
}

export interface SecurityCounts {
  total: number;
  severity: Record<Severity, number>;
  counted: number;
  unverified: number;
  rejected: number;
}

export function securityCounts(rows: readonly SecurityRow[]): SecurityCounts {
  const counts: SecurityCounts = {
    total: rows.length,
    severity: { critical: 0, high: 0, medium: 0, low: 0 },
    counted: 0,
    unverified: 0,
    rejected: 0,
  };
  for (const row of rows) {
    counts.severity[row.severity] += 1;
    counts[stateOf(row)] += 1;
  }
  return counts;
}

export interface PenaltyLine {
  severity: Severity;
  count: number;
  weight: number;
  total: number;
}

/** The penalty table of "How this score is built": counted rule-and-target pairs per severity. */
export function penaltyBreakdown(rows: readonly SecurityRow[]): {
  lines: PenaltyLine[];
  penalty: number;
  security: number;
} {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const row of rows) {
    if (row.impact > 0) {
      counts[row.severity] += 1;
    }
  }
  const lines = (Object.keys(counts) as Severity[])
    .filter((severity) => counts[severity] > 0)
    .map((severity) => ({
      severity,
      count: counts[severity],
      weight: PENALTY[severity],
      total: round2(counts[severity] * PENALTY[severity]),
    }));
  const penalty = Math.min(1, round2(lines.reduce((sum, line) => sum + line.total, 0)));
  return { lines, penalty, security: round2(1 - penalty) };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** `0.74`. */
export function fixed2(value: number): string {
  return value.toFixed(2);
}

/** `−0.40` with a real minus sign, or `±0.00`. */
export function impactText(impact: number): string {
  return impact > 0 ? `−${fixed2(impact)}` : '±0.00';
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

/** The Security row of the Health panel: scored, scanning, or n/a with the reason. */
export function securityState(run: RunState, now: number, findings: number): SecurityState {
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
      findings === 0
        ? 'Nothing it reported is scored'
        : `The ${String(findings)} ${findings === 1 ? 'finding' : 'findings'} it reported are listed, not scored`;
    return {
      kind: 'na',
      reason: `Scanner did not complete: ${incompleteReason(run.mode, scanner)}`,
      warn: true,
      detail: listed,
    };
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

function incompleteReason(mode: RunMode, scanner: ScannerSummary): string {
  const files = scanner.sast.filesScanned;
  const after = `${files.toLocaleString('en-US')} ${files === 1 ? 'file' : 'files'}`;
  if (scanner.sast.limitHit !== undefined) {
    return `the walk reached its ${scanner.sast.limitHit === 'files' ? 'file-count' : 'size'} cap after ${after}`;
  }
  if (scanner.reason === 'cancelled') {
    return `the run was cancelled after ${after}`;
  }
  return `its ${clock(modeInfo(mode).scanMs)} share of the budget ran out after ${after}`;
}

/** Why findings stayed unverified, for the summary strip. */
export function unverifiedReason(run: RunState): string {
  const llm = run.llm;
  if (llm === null || llm.status === 'disabled') {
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
  return 'the model was not sure';
}

// Weights -----------------------------------------------------------------------------------

export interface WeightSegment {
  key: 'functional' | 'stability' | 'a11y' | 'security';
  label: string;
  /** Base weight; the segment's width. */
  base: number;
  value: number | null;
  /** Share of the overall score after n/a weights are dropped; null when n/a. */
  effective: number | null;
}

/**
 * The weights behind the overall score (SPEC §7). Quick keeps three weights (0.5 / 0.3 / 0.2);
 * Standard and Deep use four (0.4 / 0.25 / 0.15 / 0.2). An n/a sub-score drops out and the others
 * are divided by what is left.
 */
export function weightSegments(mode: RunMode, score: HealthScore | null): WeightSegment[] {
  const quick = mode === 'quick';
  const parts: Omit<WeightSegment, 'effective'>[] = [
    {
      key: 'functional',
      label: 'Functional',
      base: quick ? 0.5 : 0.4,
      value: score?.functional ?? null,
    },
    {
      key: 'stability',
      label: 'Stability',
      base: quick ? 0.3 : 0.25,
      value: score?.stability ?? null,
    },
    { key: 'a11y', label: 'A11y', base: quick ? 0.2 : 0.15, value: score?.a11y ?? null },
    {
      key: 'security',
      label: 'Security',
      base: 0.2,
      value: quick ? null : (score?.security ?? null),
    },
  ];
  const present = parts
    .filter((part) => part.value !== null && !(quick && part.key === 'security'))
    .reduce((sum, part) => sum + part.base, 0);
  return parts.map((part) => ({
    ...part,
    effective:
      part.value === null || present === 0 || (quick && part.key === 'security')
        ? null
        : part.base / present,
  }));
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
    title: 'Not run: the run was cancelled first',
    body: () => 'The audit runs with the scanner. The run ended before it started.',
  },
  deadline: {
    title: 'Not run: the run’s time ran out first',
    body: () => 'The audit runs with the scanner. The run reached its deadline before it started.',
  },
};

function hostOf(origin: string | undefined): string {
  if (origin === undefined) {
    return 'the registry';
  }
  return URL.canParse(origin) ? new URL(origin).host : origin;
}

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
  if (audit.status === 'failed' || audit.reason === 'timeout') {
    return {
      kind: 'failed',
      chip: 'Did not complete',
      title:
        audit.reason === 'timeout' || /ETIMEDOUT|timed out/i.test(audit.message ?? '')
          ? `Did not complete: ${hostOf(audit.registryOrigin)} did not answer in time`
          : 'Did not complete: the audit failed',
      body: `${command} ${audit.message ?? 'did not finish'}. No result was used.`,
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
