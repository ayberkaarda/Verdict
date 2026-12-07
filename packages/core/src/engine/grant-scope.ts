// Grant scoping for non-interactive front ends (SPEC §4.8, "Grants for non-interactive front
// ends"). The MCP server answers run, finding and bundle lookups only for what its grants cover:
//
// - a managed run is visible only if its project folder lies inside a granted root;
// - an attach run is visible only if its attach origin and every origin of its OriginSet are
//   granted, and its source evidence (mapped file locations, stack evidence, verified files,
//   patches, and the LLM's source-derived reasoning) only if its project folder is also inside a
//   granted root;
// - an unknown run or result, and one outside the grants, get the same answer: `null`.
//
// Grants are canonical folder paths and normalised origins. They come from the front end's launch
// configuration or its client's roots, never from a tool argument; this module only applies them.

import { parse, resolve } from 'node:path';
import { and, eq, inArray, sql, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import {
  StepSchema,
  type BundleFinding,
  type FailureBundle,
  type FindingInfo,
  type RunDetail,
  type RunListItem,
} from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import {
  evidence,
  findings as findingRows,
  projects,
  runs,
  testResults,
  workspaceTrust,
} from '../db/schema.js';
import { normaliseOrigin } from '../network/origin-set.js';
import { isDeviceNamespacePath, isInsideRoot, PathPolicy } from '../policy/path-policy.js';

/** The folders and origins a front end may see and act on. */
export interface GrantSet {
  /** Canonical folder paths (native realpath). */
  readonly roots: readonly string[];
  /** Normalised origins (`scheme://host:port`). */
  readonly origins: readonly string[];
}

/** Placeholder for text that requires access to the project folder. */
export const WITHHELD_SOURCE_TEXT = 'Source access is required to view this text.';

/** Project rows of attach runs without a folder are keyed `attach:<origin>`. */
const ATTACH_PROJECT_PREFIX = 'attach:';

/** How much of the run history `listRuns` walks at most, newest first. */
const LIST_SCAN_PAGES = 20;
const LIST_PAGE_SIZE = 100;

/**
 * Canonicalises granted folders with the native realpath. Folders that do not exist or cannot be
 * resolved are returned in `rejected` and grant nothing.
 */
export async function canonicalGrantRoots(
  paths: readonly string[],
): Promise<{ readonly roots: string[]; readonly rejected: string[] }> {
  const roots: string[] = [];
  const rejected: string[] = [];
  for (const path of paths) {
    try {
      if (!isLocalPath(path)) throw new Error('non-local root');
      const absolute = resolve(path);
      if (!isLocalPath(absolute)) throw new Error('non-local root');
      const canonical =
        process.platform === 'win32'
          ? await (await PathPolicy.create(parse(absolute).root)).resolveDirectory(absolute)
          : (await PathPolicy.create(absolute)).root;
      if (!roots.includes(canonical)) roots.push(canonical);
    } catch {
      rejected.push(path);
    }
  }
  return { roots, rejected };
}

function isLocalPath(path: string): boolean {
  return !path.includes('\0') && !/^[\\/]{2}/.test(path) && !isDeviceNamespacePath(path);
}

/** Resolves a local directory only after its lexical path is inside a configured grant. */
export async function resolveGrantedProjectPath(
  grants: GrantSet,
  input: string,
): Promise<string | null> {
  if (!isLocalPath(input)) return null;
  const path = resolve(input);
  if (!isLocalPath(path)) return null;
  for (const root of grants.roots) {
    const windows = process.platform === 'win32';
    const lexicalMatch = windows
      ? isInsideRoot(root.toLowerCase(), path.toLowerCase())
      : isInsideRoot(root, path);
    if (!isLocalPath(root) || !lexicalMatch) continue;
    try {
      // The drive-root walk also checks ancestors of the grant for remote links.
      if (windows) await (await PathPolicy.create(parse(root).root)).resolveDirectory(root);
      const policy = await PathPolicy.create(root);
      if (policy.root !== root) continue;
      return await policy.resolveDirectory(path);
    } catch {
      // A path inside more than one grant may still resolve through another granted root.
    }
  }
  return null;
}

function workspaceGranted(path: string | SQLWrapper) {
  return sql<number>`exists (
    select 1 from ${workspaceTrust}
    where ${workspaceTrust.canonicalPath} = ${path} and ${workspaceTrust.revokedAt} is null
  )`;
}

/** Whether the trust store has an active grant for this canonical folder. */
export function hasWorkspaceGrant(db: DatabaseService, path: string): boolean {
  return (
    db.db.get<{ granted: number }>(sql`select ${workspaceGranted(path)} as granted`).granted === 1
  );
}

/** The normalised origin of a granted URL, or `null` when it is not a plain http(s) origin. */
export function grantOrigin(url: string): string | null {
  try {
    return normaliseOrigin(url);
  } catch {
    return null;
  }
}

/** True if the canonical path equals a granted root or lies below one. */
export function isPathGranted(grants: GrantSet, canonicalPath: string): boolean {
  return grants.roots.some((root) => isInsideRoot(root, canonicalPath));
}

/** True if the URL's normalised origin is granted. */
export function isOriginGranted(grants: GrantSet, url: string): boolean {
  const origin = grantOrigin(url);
  return origin !== null && grants.origins.includes(origin);
}

/** What the grants allow for one run. */
export type RunAccess =
  | { readonly visible: false }
  | {
      readonly visible: true;
      readonly runId: string;
      /** Source excerpts, mapped file locations and patches may be shown. */
      readonly sourceEvidence: boolean;
    };

const HIDDEN: RunAccess = { visible: false };

const StoredTargetSchema = z.object({
  kind: z.enum(['managed', 'attach']),
  url: z.string().optional(),
  projectPath: z.string().optional(),
});

const StoredOriginsSchema = z.array(z.string());

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The history queries the scope filters; the engine handlers provide them, redacted. */
export interface ScopedHistorySource {
  readonly 'engine.runs.list': (params: {
    limit: number;
    cursor?: string | undefined;
  }) => Promise<{ runs: RunListItem[]; nextCursor: string | null }>;
  readonly 'engine.runs.get': (params: { runId: string }) => Promise<RunDetail | null>;
  readonly 'engine.findings.list': (params: {
    runId: string;
  }) => Promise<{ findings: FindingInfo[] }>;
  readonly 'engine.bundle.get': (params: { resultId: string }) => Promise<FailureBundle | null>;
}

export interface GrantScopeOptions {
  readonly db: DatabaseService;
  /** Redacting history queries (the engine handlers). */
  readonly history: ScopedHistorySource;
  /** The current grants; read on every lookup, so a changed client roots list applies at once. */
  readonly grants: () => GrantSet;
  /** Intersect configured roots with active grants for individual project folders. */
  readonly requireWorkspaceTrust?: boolean;
}

const BROWSER_EVIDENCE = new Set<FailureBundle['evidence'][number]['kind']>([
  'screenshot',
  'aria_snapshot',
  'console',
  'page_error',
  'http_response',
  'transport_failure',
  'visual_diff',
]);
const NO_EVIDENCE_IDS: ReadonlySet<string> = new Set<string>();
const STEP_ACTIONS = new Set<string>(
  StepSchema.options.flatMap((step) => [...step.shape.action.values]),
);

/** Secondary scrub for source locations embedded in browser-derived strings. */
function scrubBrowserText(text: string): string {
  return text.replace(
    /[^\s"'<>()[\]{},;]+(?::|%3a)\d+(?::|%3a)\d+\b/gi,
    '[source location withheld]',
  );
}

function browserUrl(value: string | null): string | null {
  if (value === null) return null;
  const url = URL.parse(value);
  if (url === null || !['http:', 'https:'].includes(url.protocol)) return null;
  return scrubBrowserText(`${url.origin}${url.pathname}`);
}

/**
 * Rule ids that name the finding's origin-level check (headers, CORS) stay; ids derived from
 * source files or lockfiles (`deps.advisory:*`, SAST rules on a workspace path) are withheld
 * from browser-only views.
 */
function browserRuleId(finding: FindingInfo): string | null {
  if (finding.ruleId === null || finding.ruleId.startsWith('deps.')) return null;
  const target = finding.target === null ? undefined : URL.parse(finding.target);
  return target !== undefined && target !== null && ['http:', 'https:'].includes(target.protocol)
    ? finding.ruleId
    : null;
}

/** Allowlisted finding metadata and links to browser evidence, with fixed text for omitted fields. */
export function findingWithoutSource(
  finding: FindingInfo,
  browserEvidenceIds = NO_EVIDENCE_IDS,
): FindingInfo {
  return {
    id: finding.id,
    resultId: finding.resultId,
    pageId: finding.pageId,
    source: finding.source,
    severity: finding.severity,
    confidence: finding.confidence,
    category: finding.category,
    title: WITHHELD_SOURCE_TEXT,
    observations: finding.observations.flatMap(({ evidenceIds }) => {
      const ids = evidenceIds.filter((id) => browserEvidenceIds.has(id));
      return ids.length === 0 ? [] : [{ text: WITHHELD_SOURCE_TEXT, evidenceIds: ids }];
    }),
    hypothesis: WITHHELD_SOURCE_TEXT,
    recommendation: WITHHELD_SOURCE_TEXT,
    reproductionSteps: [],
    patchStatus: 'none',
    hasPatch: false,
    files: [],
    ruleId: browserRuleId(finding),
    target: null,
    ...(finding.verification === undefined || finding.verification === null
      ? {}
      : { verification: finding.verification }),
    specSlug: null,
    pageUrl: browserUrl(finding.pageUrl),
  };
}

/** The browser-only bundle allowlist: result metadata, step actions and browser evidence. */
export function bundleWithoutSource(bundle: FailureBundle): FailureBundle {
  const evidence = bundle.evidence
    .filter((entry) => BROWSER_EVIDENCE.has(entry.kind))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      ownerKind: entry.ownerKind,
      ownerId: entry.ownerId,
      storage: entry.storage,
      name: entry.name === null ? null : scrubBrowserText(entry.name),
      bytes: entry.bytes,
      available: entry.available,
    }));
  const browserEvidenceIds = new Set(evidence.map((entry) => entry.id));
  const findings: BundleFinding[] = bundle.findings.map((finding) => ({
    ...findingWithoutSource(finding, browserEvidenceIds),
    patch: null,
    critic: null,
  }));
  const { result, spec, failingStep } = bundle;
  const stepInfo = ({ index, action }: FailureBundle['spec']['steps'][number]) => ({
    index,
    action: browserAction(action),
    step: null,
  });
  return {
    runId: bundle.runId,
    resultId: bundle.resultId,
    result: {
      status: result.status,
      attempts: result.attempts,
      durationMs: result.durationMs,
      failedStepIndex: result.failedStepIndex,
      errorMessage: null,
      healed: result.healed,
      heal: null,
    },
    spec: {
      specId: spec.specId,
      slug: browserSlug(spec.origin, spec.slug),
      title: WITHHELD_SOURCE_TEXT,
      origin: spec.origin,
      status: spec.status,
      revisionId: spec.revisionId,
      revision: spec.revision,
      reason: spec.reason,
      currentRevisionId: spec.currentRevisionId,
      steps: spec.steps.map(stepInfo),
    },
    actionHistory: bundle.actionHistory.map(({ t, phase, stepIndex, action, ok, durationMs }) => ({
      t,
      phase,
      stepIndex,
      action: browserAction(action),
      ok,
      durationMs,
      target: null,
    })),
    failingStep: failingStep === null ? null : { ...stepInfo(failingStep), error: null },
    findings,
    locations: { status: 'unknown' },
    evidence,
    screenshotEvidenceId:
      bundle.screenshotEvidenceId !== null && browserEvidenceIds.has(bundle.screenshotEvidenceId)
        ? bundle.screenshotEvidenceId
        : null,
  };
}

function browserAction(action: string): string {
  return STEP_ACTIONS.has(action) ? action : 'unknown';
}

function browserSlug(origin: string, slug: string): string {
  return origin === 'smoke' && /^smoke-[a-z0-9-]+$/.test(slug) ? slug : 'withheld';
}

/** Allowlisted run summary fields for browser-only views. */
function runWithoutSource(run: RunListItem): RunListItem {
  const { score } = run;
  return {
    id: run.id,
    projectId: run.projectId,
    projectName: null,
    target: { kind: run.target.kind, url: browserUrl(run.target.url) },
    mode: run.mode,
    status: run.status,
    phase: run.phase,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    partial: run.partial,
    tests: run.tests,
    findings: run.findings,
    score:
      score === null
        ? null
        : {
            overall: score.overall,
            functional: score.functional,
            stability: score.stability,
            a11y: score.a11y,
            security: score.security,
            notes: [],
          },
  };
}

/** Allowlisted run detail used in browser-only tool reports. */
export function runDetailWithoutSource(detail: RunDetail): RunDetail {
  return {
    summary: runWithoutSource(detail.summary),
    origins: detail.origins.flatMap((origin) => {
      const url = browserUrl(origin);
      return url === null ? [] : [url];
    }),
    metrics: null,
    pages: [],
    results: detail.results.map((result) => ({
      id: result.id,
      specId: result.specId,
      slug: browserSlug(result.origin, result.slug),
      title: WITHHELD_SOURCE_TEXT,
      origin: result.origin,
      specStatus: result.specStatus,
      revisionId: result.revisionId,
      revision: result.revision,
      currentRevision: result.currentRevision,
      status: result.status,
      attempts: result.attempts,
      durationMs: result.durationMs,
      failedStepIndex: result.failedStepIndex,
      errorMessage: null,
      healed: result.healed,
      healPending: result.healPending,
      findings: result.findings,
    })),
    findingsBySource: detail.findingsBySource,
  };
}

const accessFields = {
  runId: runs.id,
  targetJson: runs.targetJson,
  originsJson: runs.originsJson,
  projectPath: projects.path,
  workspaceTrusted: workspaceGranted(projects.path),
};

interface AccessRow {
  readonly runId: string;
  readonly targetJson: string;
  readonly originsJson: string;
  readonly projectPath: string | null;
  readonly workspaceTrusted: number;
}

/** Run, finding and bundle lookups limited to a front end's grants (SPEC §4.8). */
export class GrantScope {
  private readonly db: DatabaseService;
  private readonly history: ScopedHistorySource;
  private readonly grants: () => GrantSet;
  private readonly requireWorkspaceTrust: boolean;

  constructor(options: GrantScopeOptions) {
    this.db = options.db;
    this.history = options.history;
    this.grants = options.grants;
    this.requireWorkspaceTrust = options.requireWorkspaceTrust ?? false;
  }

  /** What the grants allow for a run; unknown and foreign runs are both `visible: false`. */
  access(runId: string): RunAccess {
    const row = this.db.db
      .select(accessFields)
      .from(runs)
      .leftJoin(projects, eq(projects.id, runs.projectId))
      .where(eq(runs.id, runId))
      .get();
    return this.rowAccess(row);
  }

  private rowAccess(row: AccessRow | undefined): RunAccess {
    const grants = this.grants();
    if (row === undefined) return HIDDEN;
    const target = StoredTargetSchema.safeParse(parseJson(row.targetJson));
    if (!target.success) return HIDDEN;
    const folder =
      row.projectPath === null || row.projectPath.startsWith(ATTACH_PROJECT_PREFIX)
        ? undefined
        : row.projectPath;
    const folderGranted =
      folder !== undefined &&
      isPathGranted(grants, folder) &&
      (!this.requireWorkspaceTrust || row.workspaceTrusted === 1);

    if (target.data.kind === 'managed') {
      return folderGranted ? { visible: true, runId: row.runId, sourceEvidence: true } : HIDDEN;
    }
    const url = target.data.url;
    if (url === undefined || !isOriginGranted(grants, url)) return HIDDEN;
    const origins = StoredOriginsSchema.safeParse(parseJson(row.originsJson));
    if (!origins.success) return HIDDEN;
    if (!origins.data.every((origin) => isOriginGranted(grants, origin))) return HIDDEN;
    return { visible: true, runId: row.runId, sourceEvidence: folderGranted };
  }

  /** The run a result belongs to, if the grants show it. */
  private resultRow(resultId: string): AccessRow | undefined {
    return this.db.db
      .select(accessFields)
      .from(testResults)
      .innerJoin(runs, eq(runs.id, testResults.runId))
      .leftJoin(projects, eq(projects.id, runs.projectId))
      .where(eq(testResults.id, resultId))
      .get();
  }

  /** Visible runs, newest first, at most `limit`. */
  async listRuns(limit: number): Promise<RunListItem[]> {
    const visible: RunListItem[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < LIST_SCAN_PAGES && visible.length < limit; page += 1) {
      const answer = await this.history['engine.runs.list']({
        limit: LIST_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const run of answer.runs) {
        if (visible.length >= limit) break;
        const access = this.access(run.id);
        if (access.visible) visible.push(access.sourceEvidence ? run : runWithoutSource(run));
      }
      if (answer.nextCursor === null) break;
      cursor = answer.nextCursor;
    }
    return visible;
  }

  /** The run detail, or `null` when unknown or outside the grants. */
  async getRun(runId: string): Promise<RunDetail | null> {
    if (!this.access(runId).visible) return null;
    const detail = await this.history['engine.runs.get']({ runId });
    const access = this.access(runId);
    if (detail === null || !access.visible) return null;
    return access.sourceEvidence ? detail : runDetailWithoutSource(detail);
  }

  /** Findings of a run, or `null` when unknown or outside the grants. */
  async findings(runId: string): Promise<FindingInfo[] | null> {
    if (!this.access(runId).visible) return null;
    const { findings } = await this.history['engine.findings.list']({ runId });
    const access = this.access(runId);
    if (!access.visible) return null;
    if (access.sourceEvidence) return findings;
    const probeEvidence = this.probeEvidenceIds(runId);
    return findings.map((item) =>
      findingWithoutSource(item, item.source === 'probe' ? probeEvidence : undefined),
    );
  }

  /**
   * Stored browser-side evidence (the redacted probe exchange, never request headers or cookies)
   * owned by probe findings; origin grants may see it.
   */
  private probeEvidenceIds(runId: string): ReadonlySet<string> {
    const owners = this.db.db
      .select({ id: findingRows.id })
      .from(findingRows)
      .where(and(eq(findingRows.runId, runId), eq(findingRows.source, 'probe')))
      .all()
      .map((row) => row.id);
    if (owners.length === 0) return NO_EVIDENCE_IDS;
    return new Set(
      this.db.db
        .select({ id: evidence.id })
        .from(evidence)
        .where(
          and(
            eq(evidence.runId, runId),
            eq(evidence.ownerKind, 'finding'),
            eq(evidence.kind, 'http_response'),
            inArray(evidence.ownerId, owners),
          ),
        )
        .all()
        .map((row) => row.id),
    );
  }

  /** The failure bundle of a result, or `null` when unknown or outside the grants. */
  async bundle(resultId: string): Promise<FailureBundle | null> {
    const row = this.resultRow(resultId);
    if (!this.rowAccess(row).visible) return null;
    const bundle = await this.history['engine.bundle.get']({ resultId });
    const access = this.rowAccess(row);
    if (!access.visible || bundle?.runId !== access.runId) return null;
    return access.sourceEvidence ? bundle : bundleWithoutSource(bundle);
  }
}
