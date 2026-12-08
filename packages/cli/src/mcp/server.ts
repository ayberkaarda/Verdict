// `verdict mcp`: an MCP server over the same engine as the desktop sidecar and `verdict run`
// (SPEC §4.1, §4.8). Three tools: `run_verdict`, `get_findings` and `get_failure_bundle`, with
// Zod-validated inputs. The client may be steered by untrusted content, so authority never comes
// from tool arguments:
//
// - roots and origins come from the launch configuration or the client's roots (grants.ts);
// - every lookup goes through the core GrantScope; foreign and unknown ids are both "not found";
// - managed launch and deep runs need the user's approval through MCP elicitation, and are refused
//   when the client offers none; Quick and Standard attaches use origin grants;
// - active probes of an attached or reused app are authorised only by the launch configuration
//   (`--allow-probes <origin>`); no elicitation answer or tool argument authorises them;
// - cloud LLM origins are allowed only by the launch configuration (`--allow-cloud-provider`);
// - dependency audits use stored consent and launch flags (`--allow-audit-registry`).
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  RootsListChangedNotificationSchema,
  type CallToolResult,
  type ServerNotification,
  type ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { z } from 'zod';
import {
  createDefaultStages,
  createEngineHandlers,
  ENGINE_VERSION,
  findingWithoutSource,
  grantOrigin,
  GrantScope,
  hasWorkspaceGrant,
  isPathGranted,
  recordConsentSafely,
  resolveGrantedProjectPath,
  runDetailWithoutSource,
  type DatabaseService,
  type EngineHandlerOptions,
  type GrantSet,
  type SessionAuditConsents,
} from '@verdict/core';
import type { McpApprovalAction, RunEvent, RunSummary, RunTarget } from '@verdict/shared';
import { auditConsentCheck } from '../audit.js';
import { displayText } from '../display-text.js';
import { childEnvironment, buildLlmStage, type LlmFlags } from '../llm.js';
import { deepAttachMessage, deepManagedMessage } from '../probes.js';
import { clientRootFolders, effectiveGrants, type LaunchGrants } from './grants.js';

type EngineRunOptions = NonNullable<EngineHandlerOptions['runs']>;
type ConfirmationPort = NonNullable<EngineRunOptions['confirm']>;
type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type ApprovalTarget = { readonly path: string } | { readonly origin: string };

/** A function, so callers re-read the signal after each `await`. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export const MCP_SERVER_NAME = 'verdict';

/** The answer for an unknown run or result and for one outside the grants alike. */
export const NOT_FOUND = 'not found';

/** How long shutdown waits for active runs to finish their teardown. */
const SHUTDOWN_WAIT_MS = 3_000;

export interface McpServerOptions {
  readonly db: DatabaseService;
  readonly dataDir: string;
  readonly grants: LaunchGrants;
  /** Session audit consent from the server's launch flags. */
  readonly auditConsents?: SessionAuditConsents;
  /**
   * `--allow-probes` origins, canonical loopback (`parseProbeOrigins`): the only probe grants of
   * the session, given to every Deep run. Elicitation answers never add one.
   */
  readonly allowProbes?: readonly string[] | undefined;
  /** LLM roles and cloud origins from the launch configuration. */
  readonly llm: LlmFlags;
  /** Diagnostics; never stdout, which carries the protocol. */
  readonly stderr: NodeJS.WritableStream;
  /** The process environment (default `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Overrides for tests and tuning (stages, budgets, workers). */
  readonly engine?:
    | Partial<Omit<EngineRunOptions, 'dataDir' | 'onEvent' | 'onRunDone' | 'confirm' | 'signal'>>
    | undefined;
}

export interface VerdictMcpServer {
  readonly server: McpServer;
  /** Current host-configured roots and origins. Projects must also be trusted. */
  grants(): GrantSet;
  /** Cancels active runs and waits (bounded) for their teardown. */
  close(): Promise<void>;
}

const IdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, 'not a valid id');

const RunVerdictInput = z.strictObject({
  url: z
    .string()
    .max(2048)
    .optional()
    .describe('Attach to an app that is already running at this URL; its origin must be granted.'),
  projectPath: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe(
      'Project folder inside a granted root: launched (managed run, needs approval) without url, read-only source context with url.',
    ),
  mode: z.enum(['quick', 'standard', 'deep']).default('quick'),
  wait: z
    .boolean()
    .default(true)
    .describe('Wait for the run to finish (default) or return its id at once.'),
});

const GetFindingsInput = z.strictObject({
  runId: IdSchema.optional().describe('Omit to list the visible runs, newest first.'),
  limit: z.int().min(1).max(100).default(20),
});

const GetFailureBundleInput = z.strictObject({
  resultId: IdSchema.describe('A test result id from run_verdict or get_findings.'),
});

/**
 * Tool results carry project-derived text: controls become visible escapes. Newlines and tabs
 * stay (stack traces, patches); JSON already escapes them in the result text.
 */
function toolValue(value: unknown): unknown {
  if (typeof value === 'string') return displayText(value, true);
  if (Array.isArray(value)) return value.map((item: unknown) => toolValue(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [displayText(key), toolValue(item)]),
  );
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(toolValue(value), null, 2) }] };
}

function refused(message: string): CallToolResult {
  return { content: [{ type: 'text', text: displayText(message) }], isError: true };
}

/** Builds the MCP server; connect it to a transport with `server.connect(transport)`. */
export async function createVerdictMcpServer(
  options: McpServerOptions,
): Promise<VerdictMcpServer | { readonly error: string }> {
  const { db, stderr } = options;
  const allowProbes = [...(options.allowProbes ?? [])];
  const env = options.env ?? process.env;
  const llm = await buildLlmStage(db, options.llm, { env, stderr, ask: undefined });
  if ('error' in llm) return { error: llm.error };

  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: ENGINE_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Verdict tests web apps. Folders and origins are granted by the server configuration, not by tool arguments.',
    },
  );

  // --- Grants -------------------------------------------------------------------------------
  let clientRoots: string[] = [];
  const grants = (): GrantSet => effectiveGrants(options.grants, clientRoots);
  const refreshRoots = async (signal: AbortSignal): Promise<void> => {
    try {
      const listed = await server.server.listRoots(undefined, { signal });
      if (signal.aborted) return;
      const roots = await clientRootFolders(listed.roots.map((root) => root.uri));
      // Re-read through a call: the signal can abort while the roots are resolved.
      if (!isAborted(signal)) clientRoots = roots;
    } catch (error) {
      if (signal.aborted) return;
      // Fail closed: a roots list that cannot be read grants nothing.
      clientRoots = [];
      stderr.write(
        `verdict mcp: cannot read the client's roots: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
  let rootsReady: Promise<void> = Promise.resolve();
  let rootsRefresh: AbortController | undefined;
  const rootsChanged = (): void => {
    if (
      options.grants.roots.length > 0 ||
      server.server.getClientCapabilities()?.roots === undefined
    ) {
      return;
    }
    clientRoots = [];
    rootsRefresh?.abort();
    rootsRefresh = new AbortController();
    rootsReady = refreshRoots(rootsRefresh.signal);
  };
  const waitForRoots = async (): Promise<void> => {
    let pending: Promise<void>;
    do {
      pending = rootsReady;
      await pending;
    } while (pending !== rootsReady);
  };
  server.server.oninitialized = rootsChanged;
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, rootsChanged);

  // --- Host-mediated approval -----------------------------------------------------------------
  // Each run's asynchronous work retains its own target and id, including overlapping runs.
  const approvalRun = new AsyncLocalStorage<{ target: RunTarget; runId: string | null }>();
  const canElicit = (): boolean => {
    const elicitation = server.server.getClientCapabilities()?.elicitation;
    if (elicitation === undefined) return false;
    // A client that declares only URL-mode elicitation cannot show the approval form.
    return elicitation.form !== undefined || elicitation.url === undefined;
  };
  /** Appends an approval decision; the answer stands whether or not the entry is written. */
  const recordApproval = (
    action: McpApprovalAction,
    target: ApprovalTarget,
    granted: boolean,
    runId: string | null = null,
  ): boolean => {
    recordConsentSafely(db, {
      ...target,
      kind: 'mcp_approval',
      decision: granted ? 'granted' : 'declined',
      action,
      runId,
    });
    return granted;
  };
  const approve = async (
    action: McpApprovalAction,
    target: ApprovalTarget,
    message: string,
    runId: string | null = null,
  ): Promise<boolean> => {
    // A refusal without a question (no elicitation, or it failed) is a decision too.
    const record = (granted: boolean): boolean => recordApproval(action, target, granted, runId);
    if (!canElicit()) return record(false);
    let approved: boolean;
    try {
      const answer = await server.server.elicitInput({
        mode: 'form',
        message,
        requestedSchema: {
          type: 'object',
          properties: {
            approve: { type: 'boolean', title: 'Approve', description: 'Allow this for one run' },
          },
          required: ['approve'],
        },
      });
      approved = answer.action === 'accept' && answer.content?.['approve'] === true;
    } catch {
      return record(false);
    }
    return record(approved);
  };
  // Highlighted scripts and the reuse of an unidentified listener during a run: the same approval
  // channel, declined without one.
  const confirm: ConfirmationPort = {
    confirm: (request) => {
      const run = approvalRun.getStore();
      const path = run?.target.projectPath;
      return request.kind === 'reuse-listener'
        ? approve(
            'reuse_listener',
            path === undefined ? { origin: `http://localhost:${String(request.port)}` } : { path },
            `Port ${String(request.port)} for service "${request.service}" is held by a process Verdict cannot identify. Reuse the app on that port for this run?`,
            run?.runId,
          )
        : approve(
            'risky_script',
            { path: path ?? request.cwd },
            `Script "${request.script}" in ${request.cwd} contains ${request.markers.join(', ')}:\n${request.body}\nRun it?`,
            run?.runId,
          );
    },
  };

  // --- Engine -------------------------------------------------------------------------------
  const done = new Map<string, RunSummary>();
  const waiters = new Map<string, ((summary: RunSummary) => void)[]>();
  const listeners = new Map<string, (event: RunEvent) => void>();
  const active = new Set<string>();
  const runsStop = new AbortController();
  const baseStages =
    options.engine?.stages ??
    createDefaultStages({
      db,
      env: childEnvironment(env),
      scanner: { auditConsents: auditConsentCheck(db, options.auditConsents) },
    });
  const stages = {
    ...baseStages,
    ...(llm.stage === undefined || baseStages.llm !== undefined ? {} : { llm: llm.stage }),
  };
  const handlers = createEngineHandlers({
    db,
    runs: {
      ...options.engine,
      stages,
      dataDir: options.dataDir,
      confirm,
      // No in-run question, and no origin, managed ones included, is probed unless the launch
      // flag `--allow-probes` named it.
      probeOnly: allowProbes,
      signal: runsStop.signal,
      onEvent: (event, _seq, runId) => {
        const run = approvalRun.getStore();
        if (run !== undefined) run.runId = runId;
        if (event.type !== 'run_finished') active.add(runId);
        listeners.get(runId)?.(event);
      },
      onRunDone: (runId, summary) => {
        active.delete(runId);
        listeners.delete(runId);
        const waiting = waiters.get(runId);
        waiters.delete(runId);
        if (waiting === undefined) done.set(runId, summary);
        else for (const resolve of waiting) resolve(summary);
      },
    },
  });
  const scope = new GrantScope({ db, history: handlers, grants, requireWorkspaceTrust: true });
  const whenDone = (runId: string): Promise<RunSummary> => {
    const summary = done.get(runId);
    if (summary !== undefined) return Promise.resolve(summary);
    return new Promise((resolve) => {
      waiters.set(runId, [...(waiters.get(runId) ?? []), resolve]);
    });
  };

  const runReport = async (runId: string, summary: RunSummary) => {
    await waitForRoots();
    const detail = await scope.getRun(runId);
    const findings = await scope.findings(runId);
    await waitForRoots();
    const access = scope.access(runId);
    if (detail === null || findings === null || !access.visible) return null;
    const visibleDetail = access.sourceEvidence ? detail : runDetailWithoutSource(detail);
    const visibleFindings = access.sourceEvidence
      ? findings
      : findings.map((finding) => findingWithoutSource(finding));
    return {
      runId,
      status: summary.status,
      partial: summary.partial,
      partialReason: summary.partialReason,
      tests: summary.tests,
      score: access.sourceEvidence ? summary.score : visibleDetail.summary.score,
      diagnosis: access.sourceEvidence ? summary.diagnosis : [],
      error: access.sourceEvidence ? summary.error : null,
      failedResults: visibleDetail.results
        .filter((result) => result.status !== 'passed' && result.status !== 'skipped')
        .map((result) => ({
          resultId: result.id,
          slug: result.slug,
          status: result.status,
          errorMessage: result.errorMessage,
        })),
      findings: visibleFindings.map((finding) => ({
        id: finding.id,
        resultId: finding.resultId,
        severity: finding.severity,
        source: finding.source,
        title: finding.title,
        verification: finding.verification,
      })),
    };
  };

  // --- Tools --------------------------------------------------------------------------------
  server.registerTool(
    'run_verdict',
    {
      title: 'Run Verdict',
      description:
        'Test a web app: attach to a running app on a granted origin (url), or launch a trusted project inside a granted root (projectPath, needs approval in the client). Returns the run summary with failed result ids for get_failure_bundle.',
      inputSchema: RunVerdictInput,
    },
    async (args, extra: ToolExtra) => {
      await waitForRoots();
      const current = grants();
      let projectPath: string | undefined;
      if (args.projectPath !== undefined) {
        projectPath = (await resolveGrantedProjectPath(current, args.projectPath)) ?? undefined;
        if (projectPath === undefined) {
          return refused('projectPath is outside the granted roots');
        }
      }

      let target: RunTarget;
      let attachGrant: string | undefined;
      let approvalSubject: string;
      let approvedTrust: { scriptsHash: string; lockfileHash: string | null } | undefined;
      if (args.url !== undefined) {
        const requestedOrigin = grantOrigin(args.url);
        attachGrant = current.origins.find((origin) => origin === requestedOrigin);
        if (attachGrant === undefined) {
          return refused('the url is not on a granted origin');
        }
        approvalSubject = attachGrant;
        target = {
          kind: 'attach',
          url: args.url,
          ...(projectPath === undefined ? {} : { projectPath }),
        };
      } else {
        if (projectPath === undefined) return refused('give url (attach) or projectPath (launch)');
        if (!canElicit()) {
          recordApproval('managed_launch', { path: projectPath }, false);
          return refused(
            'managed launch needs approval in the client, and this client offers no approval channel (elicitation); attach to a running app on a granted origin instead',
          );
        }
        // Intersected with Verdict's trust store: MCP never grants workspace trust.
        const status = await handlers['engine.workspace.trustStatus']({ path: projectPath });
        if (status.state !== 'trusted' || status.canonicalPath !== projectPath) {
          return refused(
            `${projectPath} is not a trusted workspace (or changed since it was trusted); trust it in Verdict first`,
          );
        }
        const plan = (status.launchPlan?.services ?? [])
          .map((service) => `  ${service.name}: ${service.command} (in ${service.cwd})`)
          .join('\n');
        const approved = await approve(
          'managed_launch',
          { path: projectPath },
          `Launch ${projectPath} for a Verdict ${args.mode} run? Install and launch run this project's code with your privileges; Verdict does not sandbox it.${plan === '' ? '' : `\nLaunch plan:\n${plan}`}`,
        );
        if (!approved) return refused('the launch was not approved');
        approvedTrust = status;
        approvalSubject = projectPath;
        target = { kind: 'managed', projectPath };
      }
      if (args.mode === 'deep') {
        // Deep mode sends active probes: the run needs approval in the client. The approval only
        // gates the run; any origin, managed or not, is probed only when `--allow-probes` named
        // it at launch.
        if (!canElicit()) {
          recordApproval(
            'deep_run',
            target.kind === 'managed' ? { path: target.projectPath } : { origin: approvalSubject },
            false,
          );
          return refused(
            'deep mode sends active probes, which need approval in the client, and this client offers no approval channel (elicitation)',
          );
        }
        const message =
          target.kind === 'managed'
            ? deepManagedMessage(approvalSubject, allowProbes)
            : deepAttachMessage(approvalSubject, allowProbes);
        const subject =
          target.kind === 'managed' ? { path: target.projectPath } : { origin: approvalSubject };
        if (!(await approve('deep_run', subject, message))) {
          return refused('active probes were not approved');
        }
      }

      if (projectPath !== undefined) {
        await waitForRoots();
        const currentRoots = grants();
        if (!isPathGranted(currentRoots, projectPath)) {
          return refused('projectPath is outside the granted roots');
        }
        if ((await resolveGrantedProjectPath(currentRoots, projectPath)) !== projectPath) {
          return refused('the folder changed while it was being approved; run again');
        }
        if (approvedTrust !== undefined) {
          const trust = await handlers['engine.workspace.trustStatus']({ path: projectPath });
          if (
            trust.state !== 'trusted' ||
            trust.canonicalPath !== projectPath ||
            trust.scriptsHash !== approvedTrust.scriptsHash ||
            trust.lockfileHash !== approvedTrust.lockfileHash
          ) {
            return refused('workspace trust changed while approval was pending; run again');
          }
        }
      }
      await waitForRoots();
      const latest = grants();
      if (projectPath !== undefined) {
        if (!isPathGranted(latest, projectPath)) {
          return refused('projectPath is outside the granted roots');
        }
        if (!hasWorkspaceGrant(db, projectPath)) {
          return refused('projectPath is not a trusted workspace');
        }
      }
      if (attachGrant !== undefined && !latest.origins.includes(attachGrant)) {
        return refused('the url is not on a granted origin');
      }
      // Probe grants come only from the launch flag; a Deep run gets all of them, and the run
      // probes those in its own origin set.
      const started = await approvalRun.run({ target, runId: null }, () =>
        args.mode === 'deep' && allowProbes.length > 0
          ? handlers['engine.run.startWithProbes']({
              target,
              mode: args.mode,
              probeOrigins: allowProbes,
            })
          : handlers['engine.run.start']({ target, mode: args.mode }),
      );
      if (!started.ok) return refused(started.message);
      const { runId } = started;
      if (!args.wait) return json({ runId, status: 'running' });

      const progressToken = extra._meta?.progressToken;
      let progress = 0;
      if (progressToken !== undefined) {
        listeners.set(runId, (event) => {
          if (event.type !== 'phase' || event.status !== 'started') return;
          progress += 1;
          void extra
            .sendNotification({
              method: 'notifications/progress',
              params: { progressToken, progress, message: event.phase },
            })
            .catch(() => undefined);
        });
      }
      const cancel = (): void => {
        void handlers['engine.run.cancel']({ runId });
      };
      extra.signal.addEventListener('abort', cancel, { once: true });
      try {
        const report = await runReport(runId, await whenDone(runId));
        return report === null ? refused(NOT_FOUND) : json(report);
      } finally {
        extra.signal.removeEventListener('abort', cancel);
      }
    },
  );

  server.registerTool(
    'get_findings',
    {
      title: 'Get findings',
      description:
        'Findings (including verification) and test results of a run visible under the grants; without runId, the visible runs newest first.',
      inputSchema: GetFindingsInput,
    },
    async (args) => {
      await waitForRoots();
      if (args.runId === undefined) return json({ runs: await scope.listRuns(args.limit) });
      const detail = await scope.getRun(args.runId);
      const findings = await scope.findings(args.runId);
      const access = scope.access(args.runId);
      if (detail === null || findings === null || !access.visible) return refused(NOT_FOUND);
      const visibleDetail = access.sourceEvidence ? detail : runDetailWithoutSource(detail);
      return json({
        run: visibleDetail.summary,
        results: visibleDetail.results.map((result) => ({
          resultId: result.id,
          slug: result.slug,
          status: result.status,
          errorMessage: result.errorMessage,
          findings: result.findings,
        })),
        findings: access.sourceEvidence
          ? findings
          : findings.map((finding) => findingWithoutSource(finding)),
      });
    },
  );

  server.registerTool(
    'get_failure_bundle',
    {
      title: 'Get failure bundle',
      description:
        'The failure bundle of one test result: steps, failing step, findings, mapped locations and the evidence index.',
      inputSchema: GetFailureBundleInput,
    },
    async (args) => {
      await waitForRoots();
      const bundle = await scope.bundle(args.resultId);
      return bundle === null ? refused(NOT_FOUND) : json(bundle);
    },
  );

  return {
    server,
    grants,
    async close() {
      rootsRefresh?.abort();
      runsStop.abort();
      if (active.size > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
          const pending = [...active];
          void Promise.all(pending.map((runId) => whenDone(runId))).then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await server.close();
    },
  };
}
