import type {
  ProbeAuthorisationRequest,
  ProbeId,
  ProbeNotRunReason,
  ProbeOriginStatus,
  ProbeSummary,
  RunMode,
  Severity,
} from '../engine/run-events';
import { type ProbeRequestEntry, type RunState, probesOf } from '../engine/run-state';
import { modeInfo } from './modes';
import type { SecurityRow } from './security';

/**
 * The security probes of a Deep run (SPEC §4.6, §9.7; DESIGN.md "Phase 6"): the fixed probe table,
 * loopback classification, authorisation and status vocabulary, and the probe summary card's
 * content. Everything shown is read from what the engine recorded (the probe summary, phase
 * events, findings) or from the fixed limits; nothing is estimated. Pure, so it is tested without
 * a DOM.
 */

/** Requests of all probes and origins in one run (`PROBE_LIMITS.maxRequests`). */
export const PROBE_REQUEST_CAP = 150;
/** An unanswered authorisation is withdrawn this long after PROBING starts. */
export const PROBE_ANSWER_GRACE_MS = 2_000;
/** Failed logins of the synthetic rate-limit user. */
export const PROBE_LOGIN_ATTEMPTS = 20;
/** The identification header every probe request carries. */
export const PROBE_HEADER = 'x-verdict-probe';

export interface ProbeInfo {
  id: ProbeId;
  label: string;
  ruleId: string;
  severity: Severity;
  /** Requests the probe may send at most (navigations and form submits included). */
  cap: number;
  /** How the dialog counts it: requests, or the rate-limit probe's login attempts. */
  unit: 'requests' | 'attempts';
  /** Method tags (`GET`, `POST logout`, `POST login`). */
  methods: readonly string[];
  /** One line on what it sends. */
  description: string;
}

/** The six probes in run order (the rate-limit probe runs last). */
export const PROBES: readonly ProbeInfo[] = [
  {
    id: 'verbose_errors',
    label: 'Verbose errors',
    ruleId: 'probe.errors.stack-trace',
    severity: 'medium',
    cap: 12,
    unit: 'requests',
    methods: ['GET'],
    description:
      'Malformed values in up to 6 query URLs, then looks for stack traces in the response.',
  },
  {
    id: 'reflected_xss',
    label: 'Reflected XSS',
    ruleId: 'probe.xss.reflected',
    severity: 'high',
    cap: 16,
    unit: 'requests',
    methods: ['GET'],
    description: 'A harmless marker tag in one query parameter or GET form field at a time.',
  },
  {
    id: 'open_redirect',
    label: 'Open redirect',
    ruleId: 'probe.redirect.open',
    severity: 'medium',
    cap: 16,
    unit: 'requests',
    methods: ['GET'],
    description:
      'Redirect parameters pointed at verdict-probe.invalid. Redirects are read, never followed.',
  },
  {
    id: 'idor',
    label: 'ID manipulation',
    ruleId: 'probe.idor.id-manipulation',
    severity: 'high',
    cap: 24,
    unit: 'requests',
    methods: ['GET'],
    description:
      'Neighbouring ids on up to 4 URLs the test account reached, signed in and signed out.',
  },
  {
    id: 'auth_bypass',
    label: 'Session after logout',
    ruleId: 'probe.auth.session-after-logout',
    severity: 'high',
    cap: 24,
    unit: 'requests',
    methods: ['GET', 'POST logout'],
    description:
      'Signs in with the test account, logs out with your form, then replays the old cookie.',
  },
  {
    id: 'rate_limit',
    label: 'Login rate limit',
    ruleId: 'probe.auth.no-rate-limit',
    severity: 'medium',
    // 20 login attempts plus the navigation to the login page.
    cap: 21,
    unit: 'attempts',
    methods: ['POST login'],
    description:
      'Failed logins as a synthetic user through your login form. Stops at the first limit.',
  },
];

const BY_ID = new Map(PROBES.map((probe) => [probe.id, probe]));
const BY_RULE = new Map(PROBES.map((probe) => [probe.ruleId, probe]));

export function probeInfo(id: ProbeId): ProbeInfo {
  const info = BY_ID.get(id);
  if (info === undefined) {
    throw new Error(`Unknown probe ${id}`);
  }
  return info;
}

/** The probe behind a probe rule id, if it is one. */
export function probeOfRule(ruleId: string): ProbeInfo | undefined {
  return BY_RULE.get(ruleId);
}

// Loopback ------------------------------------------------------------------------------------

/** What an attach URL means for probing: loopback is `localhost`, `127.0.0.0/8` or `[::1]`. */
export type ProbeHost =
  | { kind: 'loopback'; host: string; origin: string }
  | { kind: 'other'; host: string; origin: string }
  | { kind: 'invalid' };

const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function probeHost(input: string): ProbeHost {
  const text = input.trim();
  if (text === '') {
    return { kind: 'invalid' };
  }
  const candidate = /^[a-z]+:\/\//i.test(text) ? text : `http://${text}`;
  if (!URL.canParse(candidate)) {
    return { kind: 'invalid' };
  }
  const url = new URL(candidate);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '') {
    return { kind: 'invalid' };
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || IPV4_LOOPBACK.test(host);
  return { kind: loopback ? 'loopback' : 'other', host, origin: url.origin };
}

/** The 12 px line under the attach field, classified as the URL is typed. */
export function attachHostLine(input: string): {
  kind: ProbeHost['kind'];
  text: string;
} {
  const host = probeHost(input);
  switch (host.kind) {
    case 'loopback':
      return { kind: 'loopback', text: `Loopback · ${host.host} · Deep asks before probing it` };
    case 'other':
      return {
        kind: 'other',
        text: 'Not loopback · only if allowed in Settings · probes will not run',
      };
    case 'invalid':
      return { kind: 'invalid', text: 'Not a valid URL yet.' };
  }
}

/** What the Dashboard's probe note says for the chosen mode and target. */
export type ProbeNoteCase =
  | { kind: 'mode'; mode: RunMode }
  | { kind: 'managed'; services: readonly string[] }
  | { kind: 'attach'; url: string; origin: string }
  | { kind: 'non_loopback'; host: string };

export function probeNoteCase(
  mode: RunMode,
  target: { kind: 'managed'; services: readonly string[] } | { kind: 'attach'; url: string },
): ProbeNoteCase {
  if (mode !== 'deep') {
    return { kind: 'mode', mode };
  }
  if (target.kind === 'managed') {
    return { kind: 'managed', services: target.services };
  }
  const host = probeHost(target.url);
  if (host.kind === 'loopback') {
    return { kind: 'attach', url: target.url, origin: host.origin };
  }
  return { kind: 'non_loopback', host: host.kind === 'other' ? host.host : target.url };
}

/** The pre-run question shown before a Deep attach run (the engine sends none for it). */
export function preRunRequest(origin: string): ProbeAuthorisationRequest {
  return {
    origin,
    kind: 'attached',
    probes: PROBES.map((probe) => ({ id: probe.id, title: probe.label, maxRequests: probe.cap })),
    methods: ['GET', 'HEAD', 'POST'],
    loginAttempts: PROBE_LOGIN_ATTEMPTS,
  };
}

// Vocabulary ------------------------------------------------------------------------------------

export type ProbeGlyph = 'check' | 'dash' | 'clock' | 'slash' | 'triangle' | 'dot' | 'circle';

export interface ChipStyle {
  label: string;
  glyph: ProbeGlyph;
  /** Fill, text and border classes. */
  chip: string;
}

const PASSED = 'border-transparent bg-passed/14 text-passed';
const NEUTRAL = 'border-transparent bg-bg-3 text-text-2';
const WARN = 'border-warn/40 bg-warn/12 text-warn';
const OUTLINE = 'border-line-2 bg-transparent text-text-3';

export const ORIGIN_STATUS: Readonly<Record<ProbeOriginStatus, ChipStyle>> = {
  managed: { label: 'Managed', glyph: 'check', chip: PASSED },
  pre_authorised: { label: 'Pre-authorised', glyph: 'check', chip: PASSED },
  answered: { label: 'Answered', glyph: 'check', chip: PASSED },
  declined: { label: 'Declined', glyph: 'dash', chip: NEUTRAL },
  not_answered: { label: 'Not answered', glyph: 'clock', chip: WARN },
  non_loopback: { label: 'Non-loopback', glyph: 'slash', chip: OUTLINE },
  not_in_origin_set: { label: 'Not in this run', glyph: 'slash', chip: OUTLINE },
};

/** Origin statuses whose origin is in the probe scope. */
const IN_SCOPE: ReadonlySet<ProbeOriginStatus> = new Set(['managed', 'pre_authorised', 'answered']);

export type ProbeRowStatus = 'completed' | 'running' | 'queued' | 'incomplete' | 'not_run';

export const PROBE_STATUS: Readonly<Record<ProbeRowStatus, ChipStyle>> = {
  completed: { label: 'Completed', glyph: 'check', chip: NEUTRAL },
  running: { label: 'Running', glyph: 'dot', chip: 'border-transparent bg-accent/12 text-accent' },
  queued: { label: 'Queued', glyph: 'circle', chip: OUTLINE },
  incomplete: { label: 'Incomplete', glyph: 'triangle', chip: WARN },
  not_run: { label: 'Not run', glyph: 'dash', chip: OUTLINE },
};

export const REASON_TEXT: Readonly<Record<ProbeNotRunReason, string>> = {
  mode: 'not part of this mode',
  app_not_started: 'the app did not start',
  not_authorised: 'not authorised',
  non_loopback: 'non-loopback',
  no_targets: 'nothing to probe found',
  no_credentials: 'no test account configured',
  no_login_page: 'no login form found',
  login_failed: 'the test account could not sign in',
  no_logout: 'no logout form or link found',
  budget: 'request budget used up',
  deadline: 'deadline',
  cancelled: 'cancelled',
};

// The summary card ------------------------------------------------------------------------------

export type ProbePhaseKind = 'waiting' | 'probing' | 'completed' | 'incomplete' | 'not_run';

export interface ProbeOriginRow {
  origin: string;
  status: ProbeOriginStatus;
  /** `web`, `api · reused`, `attached`. */
  tag: string | null;
  note: string;
  /** Offer "Authorise on the next run". */
  next: boolean;
}

export interface ProbeTableRow {
  info: ProbeInfo;
  /** Null while the engine has not reported this probe (PROBING still running). */
  status: ProbeRowStatus | null;
  reason: string | null;
  requests: number | null;
  findings: number | null;
}

export interface ProbeCardView {
  phase: ProbePhaseKind;
  /** The header chip's words: `Probing`, `Completed`, `Incomplete · deadline`, `Not run`. */
  chip: string;
  requests: number | null;
  /**
   * Probe findings: the total as the probe summary (or, live, the run's events) records it; how
   * many counted and stayed unverified once the findings are loaded, else null (never zero).
   */
  findings: { total: number; counted: number | null; unverified: number | null };
  /** In-scope origins; null while the run has not decided them. */
  probed: number | null;
  probedNote: string;
  /** PROBING's time from its phase events; null when not recorded. */
  spentMs: number | null;
  shareMs: number;
  origins: ProbeOriginRow[];
  probes: ProbeTableRow[];
  footer: string;
  /** No origin was authorised: the call-to-action block. */
  notAuthorised: { origin: string; declined: boolean } | null;
}

/** The probe summary of a finished run, if it recorded one. */
export function probeSummaryOf(run: RunState): ProbeSummary | undefined {
  return run.summary?.scanner?.probes;
}

function hostOfOrigin(origin: string): string {
  return URL.canParse(origin) ? new URL(origin).host : origin;
}

function originKey(origin: string): string {
  return origin.replace(/\/+$/, '');
}

/** `web`, `api · reused` or `attached` for an origin, from the run's services and target. */
export function originTag(run: RunState, origin: string): string | null {
  const key = originKey(origin);
  if (
    run.target.kind === 'attach' &&
    URL.canParse(run.target.url) &&
    new URL(run.target.url).origin === key
  ) {
    return 'attached';
  }
  const service = run.services.find(
    (entry) =>
      entry.url !== undefined && URL.canParse(entry.url) && new URL(entry.url).origin === key,
  );
  if (service === undefined) {
    return null;
  }
  return service.status === 'reused' ? `${service.name} · reused` : service.name;
}

const ORIGIN_NOTE: Readonly<Record<ProbeOriginStatus, string>> = {
  managed: 'Started by this run from a trusted workspace. Not asked.',
  pre_authorised: 'Authorised for this run before it started.',
  answered: 'Authorised for this run while tests ran.',
  declined: 'Not this run. Nothing was sent to it.',
  not_answered: 'No answer recorded for this run. Not probed.',
  non_loopback: 'Never probed: not loopback.',
  not_in_origin_set: 'Not part of this run’s origins. Never probed.',
};

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/** Probe findings of the run's security rows, with what the scorer counted; null until loaded. */
function findingCounts(rows: readonly SecurityRow[] | null): ProbeCardView['findings'] | null {
  if (rows === null) {
    return null;
  }
  const probe = rows.filter((row) => row.source === 'probe');
  let counted: number | null = 0;
  let unverified = 0;
  for (const row of probe) {
    if (row.verification === 'unverified') {
      unverified += 1;
    }
    if (row.share.kind === 'unknown') {
      counted = null;
    } else if (counted !== null && (row.share.kind === 'charged' || row.share.kind === 'covered')) {
      counted += 1;
    }
  }
  return { total: probe.length, counted, unverified };
}

function phaseTime(run: RunState, nowRunMs: number): number | null {
  const phase = run.phases.probing;
  if (phase?.startedMs === undefined) {
    return null;
  }
  if (phase.status === 'done' && phase.endedMs !== undefined) {
    return Math.max(0, phase.endedMs - phase.startedMs);
  }
  if (phase.status === 'active') {
    return Math.max(0, nowRunMs - phase.startedMs);
  }
  return null;
}

/** Rule-and-target pairs of probe rules the scorer counted; null without a recorded breakdown. */
function probeCounted(run: RunState): number | null {
  const counted = run.score?.breakdown?.security?.counted;
  return counted === undefined
    ? null
    : counted.filter((entry) => entry.ruleId.startsWith('probe.')).length;
}

/**
 * The probe summary card of a Deep run. Finished runs read the recorded probe summary; a live run
 * shows what its phase events, findings and authorisation requests say, and leaves per-probe
 * results open until the summary arrives. Null for runs without probes (Quick, Standard).
 */
export function probeCardView(
  run: RunState,
  nowRunMs: number,
  /** The run's security rows; null while the stored findings load. */
  rows: readonly SecurityRow[] | null,
): ProbeCardView | null {
  if (run.mode !== 'deep') {
    return null;
  }
  const summary = probeSummaryOf(run);
  const loaded = findingCounts(rows);
  const shareMs = modeInfo('deep').probeMs;
  const spentMs = phaseTime(run, nowRunMs);
  if (summary === undefined) {
    if (run.status !== 'running') {
      return null;
    }
    const live = new Set(
      run.findings.filter((finding) => finding.source === 'probe').map((finding) => finding.id),
    ).size;
    return liveView(
      run,
      loaded ?? { total: live, counted: null, unverified: null },
      spentMs,
      shareMs,
    );
  }
  const recordedTotal = summary.probes.reduce((sum, probe) => sum + probe.findings, 0);
  const findings = {
    total: recordedTotal,
    counted: loaded?.counted ?? null,
    unverified: loaded?.unverified ?? null,
  };
  const origins: ProbeOriginRow[] = summary.origins.map((decision) => ({
    origin: decision.origin,
    status: decision.status,
    tag: originTag(run, decision.origin),
    note: ORIGIN_NOTE[decision.status],
    next: decision.status === 'not_answered',
  }));
  const reported = new Map(summary.probes.map((probe) => [probe.id, probe]));
  const probes: ProbeTableRow[] = PROBES.map((info) => {
    const entry = reported.get(info.id);
    if (entry === undefined) {
      const reason = summary.reason === undefined ? null : REASON_TEXT[summary.reason];
      return { info, status: 'not_run', reason, requests: 0, findings: null };
    }
    return {
      info,
      status: entry.status,
      reason: entry.reason === undefined ? null : REASON_TEXT[entry.reason],
      requests: entry.requests,
      findings: entry.status === 'not_run' ? null : entry.findings,
    };
  });
  const scope = summary.origins.filter((decision) => IN_SCOPE.has(decision.status));
  const others = summary.origins.filter((decision) => !IN_SCOPE.has(decision.status));
  const probed = summary.status === 'not_run' ? 0 : scope.length;
  const phase: ProbePhaseKind = summary.status;
  const chip =
    summary.status === 'completed'
      ? 'Completed'
      : summary.status === 'incomplete'
        ? `Incomplete${summary.reason === undefined ? '' : ` · ${REASON_TEXT[summary.reason]}`}`
        : 'Not run';
  const unanswered = summary.origins.find(
    (decision) => decision.status === 'declined' || decision.status === 'not_answered',
  );
  const notAuthorised =
    summary.status === 'not_run' && summary.reason === 'not_authorised' && unanswered !== undefined
      ? { origin: unanswered.origin, declined: unanswered.status === 'declined' }
      : null;
  return {
    phase,
    chip,
    requests: summary.requests,
    findings,
    probed,
    probedNote: otherOriginsNote(others.map((decision) => decision.status)),
    spentMs,
    shareMs,
    origins,
    probes,
    footer: footerOf(summary, origins, probeCounted(run), run.score?.breakdown?.security?.partial),
    notAuthorised,
  };
}

function otherOriginsNote(statuses: readonly ProbeOriginStatus[]): string {
  if (statuses.length === 0) {
    return 'every origin of the run';
  }
  const counts = new Map<ProbeOriginStatus, number>();
  for (const status of statuses) {
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const words: Partial<Record<ProbeOriginStatus, string>> = {
    declined: 'declined',
    not_answered: 'not answered',
    non_loopback: 'not loopback',
    not_in_origin_set: 'not in this run',
  };
  return [...counts.entries()]
    .map(([status, count]) => `${String(count)} ${words[status] ?? status}`)
    .join(', ');
}

function footerOf(
  summary: ProbeSummary,
  origins: readonly ProbeOriginRow[],
  counted: number | null,
  partial: boolean | undefined,
): string {
  const withdrawn = origins
    .filter((row) => row.status === 'not_answered')
    .map(
      (row) =>
        `${row.tag === null ? '' : `${row.tag.split(' · ')[0] ?? ''} on `}${hostOfOrigin(row.origin)} was not probed: the run recorded no answer for it.`,
    );
  if (summary.status === 'completed') {
    return ['Every probe that ran finished within its request cap.', ...withdrawn].join(' ');
  }
  if (summary.status === 'incomplete') {
    const why =
      summary.reason === undefined
        ? 'before every probe finished'
        : `(${REASON_TEXT[summary.reason]})`;
    return [
      `Probing stopped ${why}. The findings already reported are kept.`,
      counted === null
        ? null
        : `The score counts ${String(counted)} probe rule-and-target ${counted === 1 ? 'pair' : 'pairs'}.`,
      partial === true ? 'Security is recorded as partial.' : null,
      ...withdrawn,
    ]
      .filter((part) => part !== null)
      .join(' ');
  }
  const reason =
    summary.reason === undefined ? 'no reason was recorded' : REASON_TEXT[summary.reason];
  return `No probe ran: ${reason}. Probes that did not run never lower the score or mark it partial.`;
}

function liveView(
  run: RunState,
  findings: ProbeCardView['findings'],
  spentMs: number | null,
  shareMs: number,
): ProbeCardView {
  const phase = run.phases.probing;
  const probing = phase?.status === 'active';
  const done = phase?.status === 'done';
  const auth = probesOf(run);
  const origins: ProbeOriginRow[] = [
    ...auth.preAuthorised.map((origin): ProbeOriginRow => ({
      origin,
      status: 'pre_authorised',
      tag: originTag(run, origin),
      note: ORIGIN_NOTE.pre_authorised,
      next: false,
    })),
  ];
  return {
    phase: probing || done ? 'probing' : 'waiting',
    chip: probing || done ? 'Probing' : 'Waiting for the scan',
    requests: null,
    findings,
    probed: null,
    probedNote: 'decided when probing starts',
    spentMs,
    shareMs,
    origins,
    probes: PROBES.map((info) => ({
      info,
      status: probing || done ? null : 'queued',
      reason: null,
      requests: null,
      findings: null,
    })),
    footer: probing
      ? 'Per-probe results and request counts are recorded with the run summary when probing ends. Findings appear as they are found.'
      : 'Probes run after the scan, one request at a time, against the origins in scope.',
    notAuthorised: null,
  };
}

// In-run authorisation ---------------------------------------------------------------------------

/**
 * Where an in-run authorisation request stands for the dialog: open (with a countdown when the
 * engine sent an estimate), or withdrawn because PROBING started more than the grace ago without
 * an answer. `deadlineMs` is run-relative.
 */
export type RequestTiming = { kind: 'open'; deadlineMs: number | null } | { kind: 'withdrawn' };

export function requestTiming(
  run: RunState,
  entry: ProbeRequestEntry,
  nowRunMs: number,
): RequestTiming {
  const phase = run.phases.probing;
  if (phase?.startedMs !== undefined && nowRunMs >= phase.startedMs + PROBE_ANSWER_GRACE_MS) {
    return { kind: 'withdrawn' };
  }
  const estimate = entry.request.answerByMs;
  return {
    kind: 'open',
    deadlineMs: estimate === undefined ? null : entry.receivedMs + estimate + PROBE_ANSWER_GRACE_MS,
  };
}

/** `0:42` for a countdown; never negative. */
export function countdownText(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * The dashboard prefill behind "Authorise on the next run": always the clicked origin as the
 * attach URL, and the run's own project folder when this window knows it.
 */
export function nextRunPrefill(
  origin: string,
  projectFolder: string | undefined,
): { mode: 'deep'; attachUrl: string; projectPath: string | null } {
  return { mode: 'deep', attachUrl: originKey(origin), projectPath: projectFolder ?? null };
}

/** The Health panel's probe line of a Deep run; null when it has none to show. */
export type ProbeHealthNote =
  | { kind: 'probing'; findings: number }
  | { kind: 'completed'; requests: number }
  | { kind: 'not_run'; reason: string }
  | { kind: 'incomplete'; reason: string | null; unfinished: string };

export function probeHealthNote(run: RunState, findings: number): ProbeHealthNote | null {
  if (run.mode !== 'deep') {
    return null;
  }
  const summary = probeSummaryOf(run);
  if (summary === undefined) {
    return run.status === 'running' && run.phases.probing?.status === 'active'
      ? { kind: 'probing', findings }
      : null;
  }
  if (summary.status === 'completed') {
    return { kind: 'completed', requests: summary.requests };
  }
  if (summary.status === 'not_run') {
    return {
      kind: 'not_run',
      reason: summary.reason === undefined ? 'not run' : REASON_TEXT[summary.reason],
    };
  }
  const unfinished = summary.probes
    .filter((probe) => probe.status !== 'completed')
    .map(
      (probe) =>
        `${probeInfo(probe.id).label} ${probe.status === 'incomplete' ? 'incomplete' : 'not run'}`,
    );
  const missing = PROBES.filter(
    (info) => !summary.probes.some((probe) => probe.id === info.id),
  ).map((info) => `${info.label} not run`);
  const all = [...unfinished, ...missing];
  const text = all
    .map((part, index) => (index === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1)))
    .join(', ');
  return {
    kind: 'incomplete',
    reason: summary.reason === undefined ? null : REASON_TEXT[summary.reason],
    unfinished: text,
  };
}

export { plural, hostOfOrigin };

/** What the probe finding detail shows next to its confidence, from the recorded summary. */
export interface ProbeFindingFacts {
  probe: ProbeInfo;
  /** Requests the probe sent; null when the run recorded no summary. */
  requests: number | null;
  /** The authorisation of the finding's origin; null when not recorded. */
  origin: ProbeOriginStatus | null;
  /** IDOR without an ownership signal: unverified at 0.6, shown and not scored. */
  noOwnership: boolean;
}

export function probeFindingFacts(
  run: RunState,
  row: Pick<SecurityRow, 'ruleId' | 'target' | 'verification'>,
): ProbeFindingFacts | null {
  const probe = probeOfRule(row.ruleId);
  if (probe === undefined) {
    return null;
  }
  const summary = probeSummaryOf(run);
  const origin =
    URL.canParse(row.target) && summary !== undefined
      ? (summary.origins.find(
          (decision) =>
            URL.canParse(decision.origin) &&
            new URL(decision.origin).origin === new URL(row.target).origin,
        )?.status ?? null)
      : null;
  return {
    probe,
    requests: summary?.probes.find((entry) => entry.id === probe.id)?.requests ?? null,
    origin,
    noOwnership: probe.id === 'idor' && row.verification === 'unverified',
  };
}
