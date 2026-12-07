// The stages the orchestrator drives. The real implementations wire the existing building blocks
// (ProjectAnalyzer, LaunchPlanner, AppLauncher through CommandPolicy, SafeHttpClient, the browser
// stage); tests inject fakes.

import { basename } from 'node:path';
import { eq } from 'drizzle-orm';
import type { ServiceStatus } from '@verdict/shared';
import type {
  AuthBootstrapResult,
  BootstrapAuthOptions,
  LoginSpecInput,
} from '../auth/bootstrap.js';
import type { TestCredentialSource } from '../auth/credentials.js';
import type { ServiceOutput } from '../analysis/stack-mapper.js';
import type { DatabaseService } from '../db/database.js';
import { projects } from '../db/schema.js';
import { OriginSet, normaliseOrigin } from '../network/origin-set.js';
import { SafeHttpClient } from '../network/safe-http-client.js';
import { CommandPolicy, type WorkspaceTrustCheck } from '../policy/command-policy.js';
import type { ConfirmationPort } from '../policy/confirmation.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { AppLauncher, type HealthCheck } from '../process/app-launcher.js';
import { createProcessTable } from '../process/process-table.js';
import { ProcessTracker } from '../process/process-tracker.js';
import type { OutputLine } from '../process/ring-buffer.js';
import type { ProcessTable } from '../process/types.js';
import { createProbeClientFactory, createProbeScope, runProbes } from '../probes/index.js';
import { planLaunch } from '../project/launch-planner.js';
import { analyzeProject } from '../project/project-analyzer.js';
import type { LaunchPlan } from '../project/types.js';
import { runDependencyAudit } from '../scanner/audit/index.js';
import { runSast } from '../scanner/sast/index.js';
import type { AuditConsentCheck, AuditSpawn, ScannerStage } from '../scanner/types.js';
import type { Redactor } from '../security/redactor.js';
import { ENGINE_VERSION } from '../version.js';
import { playwrightBrowserStage, type BrowserPool, type BrowserStage } from './browser-stage.js';
import type { LlmStage } from './llm-stage.js';
import type { ProbeStageFactory } from './probe-run.js';
import { isLoopbackHost, lookupHost, readDotEnvSecrets } from './run-helpers.js';

export interface DiscoveryInput {
  readonly paths: PathPolicy;
  readonly signal: AbortSignal;
}

export interface DiscoveryResult {
  readonly projectName: string;
  readonly fingerprint: string;
  /** True when the analysis came from the fingerprint cache (SPEC §3.4). */
  readonly cacheHit: boolean;
  readonly launchPlan: LaunchPlan | null;
  /** Route paths found in the source (read-only discovery). */
  readonly routes: readonly string[];
  /** `.env*` values of the root and every workspace package, for the redactor (SPEC §11.1). */
  readonly dynamicSecrets: readonly string[];
  /** Detected frameworks, for the analyzer's framework notes (SPEC §8.2). */
  readonly frameworks?: readonly string[];
  /**
   * Non-loopback upstreams a planned service's dev-server proxy forwards to, by service name
   * (SPEC §9.7): such a service is not probed without a per-run authorisation.
   */
  readonly proxyUpstreams?: Readonly<Record<string, readonly string[]>>;
}

export interface ServiceStatusUpdate {
  readonly service: string;
  readonly status: ServiceStatus;
  readonly url?: string;
  readonly detail?: string;
}

export interface AppStageInput {
  readonly plan: LaunchPlan;
  readonly paths: PathPolicy;
  readonly trust: WorkspaceTrustCheck;
  readonly confirm: ConfirmationPort;
  /**
   * Streams service output through before lines are buffered (SPEC §4.5, §11.1); it holds back a
   * secret split across chunks and a multi-line PEM key.
   */
  readonly redactor: Redactor;
  readonly onStatus: (update: ServiceStatusUpdate) => void;
  readonly timeoutMs: number;
}

export interface StartedService {
  readonly name: string;
  /** `starting`: still not ready when startup was cut off. */
  readonly status: 'starting' | 'up' | 'reused' | 'failed';
  readonly origin: string | undefined;
  readonly servesHtml: boolean;
  readonly error: string | undefined;
  /** Last redacted stderr lines. */
  readonly stderrTail: readonly string[];
}

export interface TeardownSummary {
  readonly survivors: readonly {
    readonly pid: number;
    readonly service: string;
    readonly commandLine: string | undefined;
  }[];
  readonly busyPorts: readonly number[];
  readonly unverifiable: number;
  /** Teardown returned at its deadline; `unverifiable` and `busyPorts` hold what it left. */
  readonly timedOut?: boolean;
}

/** Owns the processes of one managed run. `teardown` is safe to call while `launch` is pending. */
export interface AppStage {
  launch(signal: AbortSignal): Promise<readonly StartedService[]>;
  /**
   * Every planned service as it stands now: settled ones with their result, the others
   * `starting`, each with its stderr tail so far. Read when startup is cut off, so a ready
   * service is used even while another is still starting.
   */
  services?(): readonly StartedService[];
  /**
   * Stops the owned processes. `timeoutMs` is the orchestrator's remaining budget: teardown
   * returns by then, reporting what it could not verify instead of blocking.
   */
  teardown(options?: { readonly timeoutMs?: number }): Promise<TeardownSummary>;
  /**
   * The redacted output each service wrote so far, with the time of every line, for correlating
   * a 5xx response with a logged stack (SPEC §8.3). Absent: no server stacks are correlated.
   */
  output?(): readonly ServiceOutput[];
  /**
   * Whether every listener on `origin`'s port is still a process this run started (its PID and
   * start time recorded by the supervisor), re-read now. A listener that exited and was replaced
   * by another process is not owned. Absent: the startup status is trusted.
   */
  ownsListener?(origin: string): Promise<boolean>;
}

export interface ReachabilityResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
}

/**
 * Logging in for specs that require authentication (SPEC §3.3). The orchestrator logs in once,
 * before the first such spec runs, and hands the state to those specs only.
 */
export interface AuthStage {
  /** The test credentials (the keyring in the desktop engine, the environment in the CLI). */
  readonly credentials: TestCredentialSource;
  /**
   * The login page (CLI `--login-spec`); its base URL defaults to the run's entry origin. Without
   * it, the login of a generated `auth` spec is used.
   */
  readonly loginSpec?: LoginSpecInput;
  /** Logs in; default `bootstrapAuth`. */
  bootstrap?(pool: BrowserPool, options: BootstrapAuthOptions): Promise<AuthBootstrapResult>;
}

export interface RunStages {
  discover(input: DiscoveryInput): Promise<DiscoveryResult>;
  createApp(input: AppStageInput): AppStage;
  /** GET on an attach URL through SafeHttpClient (loopback-only for loopback targets). */
  checkReachable(
    url: string,
    origin: string,
    loopback: boolean,
    signal: AbortSignal,
  ): Promise<ReachabilityResult>;
  /**
   * Every address a host name resolves to; a loopback attach name is pinned to one of them for
   * the browser (SPEC §4.6). Default: the system resolver.
   */
  resolveHost?(hostname: string): Promise<readonly string[]>;
  readonly browser: BrowserStage;
  /**
   * Planning and streamed generation (SPEC §3.5, §4.7). Without it the run is LLM-free (smoke
   * specs only), exactly as in Phase 1.
   */
  readonly llm?: LlmStage;
  /** Without it, specs that require authentication are skipped with that reason. */
  readonly auth?: AuthStage;
  /**
   * SAST and the dependency audit (SPEC §4.7). Without it, Standard and Deep runs do not scan
   * (no SCANNING phase, no security sub-score), exactly as before Phase 5.
   */
  readonly scanner?: ScannerStage;
  /**
   * Active security probes (SPEC §9.7). Without it, Deep runs do not probe (no PROBING phase, no
   * probe summary), exactly as before Phase 6.
   */
  readonly probes?: ProbeStageFactory;
}

/** What the dependency audit of the default stages is bound to (SPEC §4.4, §11.3). */
export interface ScannerStageOptions {
  /**
   * Stored and session consents (`anyAuditConsent`). Without them no project is consented: the
   * audit reports `not_run` (`no_consent`, or why it could not run anyway) and spawns nothing.
   */
  readonly auditConsents?: AuditConsentCheck;
  /** Default `node:child_process` `spawn` (tests record calls). */
  readonly spawn?: AuditSpawn;
  /** Home folder for the user `.npmrc`. Default `os.homedir()`. */
  readonly homeDir?: string;
  /** Audit process timeout; default 60 s. */
  readonly timeoutMs?: number;
}

export interface DefaultStagesOptions {
  readonly db: DatabaseService;
  /** Defaults to headless Chromium through Playwright. */
  readonly browser?: BrowserStage;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Defaults to `createProcessTable()`; disposed after teardown when created here. */
  readonly processTable?: () => ProcessTable;
  /** The LLM stage (`createLlmStage`); omitted: LLM-free runs. */
  readonly llm?: LlmStage;
  /** Test credentials and the login page; omitted: authenticated specs are skipped. */
  readonly auth?: AuthStage;
  /** The dependency audit's consents and spawn; the SAST walk is always wired. */
  readonly scanner?: ScannerStageOptions;
  /** Replaces the probe stage (tests); default: the real scope, clients and runner. */
  readonly probes?: ProbeStageFactory;
}

/** The PROBING stage over the probe scope, the policed probe clients and `runProbes`. */
export const createProbeStage: ProbeStageFactory = ({ pool }) => ({
  createScope: createProbeScope,
  createClients: createProbeClientFactory({
    pool,
    dedicatedBrowser: true,
    engineVersion: ENGINE_VERSION,
  }),
  run: (input) => runProbes(input),
});

/** No project may be audited: the audit reports why it would not run and spawns nothing. */
const NO_AUDIT_CONSENTS: AuditConsentCheck = {
  isConsented: () => false,
  consentedOrigins: () => [],
};

/** The scanner stage over `runSast` and, with consents, `runDependencyAudit`. */
export function createScannerStage(
  options: ScannerStageOptions & {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): ScannerStage {
  const consents = options.auditConsents ?? NO_AUDIT_CONSENTS;
  return {
    sast: (input) => runSast(input),
    audit: (input) =>
      runDependencyAudit({
        ...input,
        consents,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
        ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }),
  };
}

/** The stages over the real building blocks. */
export function createDefaultStages(options: DefaultStagesOptions): RunStages {
  const { db } = options;
  const browser = options.browser ?? playwrightBrowserStage;
  return {
    browser,
    ...(options.llm === undefined ? {} : { llm: options.llm }),
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    scanner: createScannerStage({
      ...options.scanner,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    }),
    probes: options.probes ?? createProbeStage,

    async discover({ paths }) {
      const previous = cachedFingerprint(db, paths.root);
      const analysis = await analyzeProject(paths.root, {
        readFile: (path) => paths.readFile(path),
        listDir: (path) => paths.listDir(path),
        db: db.db,
      });
      const plan = planLaunch(analysis);
      const secrets = await readDotEnvSecrets(paths, ['', ...analysis.workspaces]);
      const proxyUpstreams = await findProxyUpstreams(paths, plan.services);
      return {
        ...(Object.keys(proxyUpstreams).length === 0 ? {} : { proxyUpstreams }),
        projectName: basename(paths.root) || paths.root,
        fingerprint: analysis.fingerprint,
        cacheHit: previous === analysis.fingerprint,
        launchPlan: plan.services.length === 0 ? null : plan,
        routes: analysis.routes.map((route) => route.path),
        dynamicSecrets: secrets,
        frameworks: analysis.frameworks,
      };
    },

    createApp(input) {
      const ownTable = options.processTable === undefined;
      const table = (options.processTable ?? (() => createProcessTable(options.platform)))();
      const health = createLoopbackHealthCheck();
      const healthCheck = health.check;
      // Per-service state as it settles, for a snapshot at the startup cutoff.
      const states = new Map<string, { status: ServiceStatus; origin?: string; detail?: string }>();
      const tails = new Map<string, string[]>();
      // Every line with its time, for stack correlation after the tests ran.
      const outputs = new Map<string, OutputLine[]>();
      const commandPolicy = new CommandPolicy({
        paths: input.paths,
        trust: input.trust,
        confirm: input.confirm,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      });
      // Shared with the launcher, so the listeners of managed services can be re-verified later.
      const tracker = new ProcessTracker({
        table,
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      });
      const launcher = new AppLauncher({
        tracker,
        commandPolicy,
        table,
        redactor: input.redactor,
        healthCheck,
        confirm: input.confirm,
        timeoutMs: input.timeoutMs,
        onOutput: (service, line) => {
          const lines = outputs.get(service) ?? [];
          lines.push(line);
          if (lines.length > OUTPUT_LINES) lines.splice(0, lines.length - OUTPUT_LINES);
          outputs.set(service, lines);
          if (line.stream !== 'stderr') return;
          const tail = tails.get(service) ?? [];
          tail.push(line.line);
          if (tail.length > STDERR_TAIL) tail.shift();
          tails.set(service, tail);
        },
        onStatus: (event) => {
          states.set(event.service, {
            status: event.status,
            ...(event.origin === undefined ? {} : { origin: event.origin }),
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          });
          input.onStatus({
            service: event.service,
            status: event.status,
            ...(event.origin === undefined ? {} : { url: event.origin }),
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          });
        },
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      });
      let closed = false;
      return {
        async launch(signal) {
          const result = await launcher.launch(input.plan, signal);
          return result.services.map((service) => ({
            name: service.name,
            status: service.status,
            origin: service.origin,
            servesHtml:
              input.plan.services.find((planned) => planned.name === service.name)?.servesHtml ??
              false,
            error: service.error,
            stderrTail: service.output.tail(STDERR_TAIL, 'stderr').map((line) => line.line),
          }));
        },
        services() {
          return input.plan.services.map((planned) => {
            const state = states.get(planned.name);
            const status = state?.status ?? 'starting';
            const settled = status !== 'starting';
            return {
              name: planned.name,
              status,
              origin: settled && status !== 'failed' ? state?.origin : undefined,
              servesHtml: planned.servesHtml,
              error: status === 'failed' ? state?.detail : undefined,
              stderrTail: [...(tails.get(planned.name) ?? [])],
            };
          });
        },
        async ownsListener(origin) {
          const url = URL.parse(origin);
          if (url === null || closed) return false;
          const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
          // Descendants started since the last sample count as owned.
          await tracker.sample().catch(() => undefined);
          const listeners = (await table.listeners()).filter((entry) => entry.port === port);
          if (listeners.length === 0) return false;
          for (const listener of listeners) {
            if (listener.pid === undefined) return false;
            const info = await table.get(listener.pid).catch(() => undefined);
            if (info === undefined || !tracker.isOwned(info.pid, info.startTime)) return false;
          }
          return true;
        },
        output() {
          return input.plan.services.map((planned) => {
            const origin = states.get(planned.name)?.origin;
            return {
              name: planned.name,
              origins: origin === undefined ? [] : [origin],
              lines: [...(outputs.get(planned.name) ?? [])],
            };
          });
        },
        async teardown(options) {
          try {
            const report = await launcher.teardown(
              options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
            );
            return {
              survivors: report.survivors.map(({ pid, service, commandLine }) => ({
                pid,
                service,
                commandLine,
              })),
              busyPorts: report.busyPorts,
              unverifiable: report.unverifiable.length,
              timedOut: report.timedOut,
            };
          } finally {
            if (!closed) {
              closed = true;
              await health.close();
              if (ownTable) await table.dispose().catch(() => undefined);
            }
          }
        },
      };
    },

    resolveHost: lookupHost,

    async checkReachable(url, origin, loopback, signal) {
      const client = new SafeHttpClient({
        allowedOrigins: new OriginSet([origin]),
        loopbackOnly: loopback,
        maxResponseBytes: 1024 * 1024,
      });
      try {
        const response = await client.get(url, { signal });
        return { ok: response.status < 500, status: response.status };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        await client.close();
      }
    },
  };
}

/** Dev-server configuration files that may declare a proxy, relative to a service's folder. */
const PROXY_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.mts',
  'vite.config.cjs',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'next.config.cjs',
  'vue.config.js',
  'webpack.config.js',
  'proxy.conf.json',
  'proxy.conf.js',
  'src/setupProxy.js',
  'src/setupProxy.ts',
] as const;

const CONFIG_URL = /\bhttps?:\/\/[^\s'"`)<>,;\\]+/gi;
/** A URL counts as a proxy upstream when one of these words comes shortly before it. */
const PROXY_CONTEXT = /proxy|target|destination|rewrites|upstream|forward/i;
const PROXY_CONTEXT_CHARS = 300;

/** Removes block comments and whole-line `//` comments (documentation links are not upstreams). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Non-loopback upstreams each planned service's dev-server proxy forwards to: URLs in a proxy
 * context of its Vite, Next.js, Vue CLI, webpack or Angular proxy configuration, and the
 * `package.json` `proxy` field. It errs on the side of asking: a match only means the service is
 * probed after a per-run authorisation instead of automatically.
 */
export async function findProxyUpstreams(
  paths: PathPolicy,
  services: readonly { readonly name: string; readonly cwd: string }[],
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const service of services) {
    const folder = service.cwd
      .replace(/\\/g, '/')
      .replace(/^\.\/?$/, '')
      .replace(/\/$/, '');
    const prefix = folder === '' ? '' : `${folder}/`;
    const urls = new Set<string>();
    for (const file of PROXY_CONFIG_FILES) {
      const text = await paths.readFile(`${prefix}${file}`).catch(() => null);
      if (text === null) continue;
      const code = stripComments(text);
      for (const match of code.matchAll(CONFIG_URL)) {
        const before = code.slice(Math.max(0, match.index - PROXY_CONTEXT_CHARS), match.index);
        if (PROXY_CONTEXT.test(before)) urls.add(match[0]);
      }
    }
    const manifest = await paths.readFile(`${prefix}package.json`).catch(() => null);
    if (manifest !== null) {
      try {
        const proxy: unknown = (JSON.parse(manifest) as { proxy?: unknown }).proxy;
        if (typeof proxy === 'string') urls.add(proxy);
      } catch {
        // Not JSON: nothing declared.
      }
    }
    const upstreams = new Set<string>();
    for (const url of urls) {
      const parsed = URL.parse(url);
      if (parsed === null || isLoopbackHost(parsed.hostname)) continue;
      upstreams.add(parsed.origin);
    }
    if (upstreams.size > 0) out[service.name] = [...upstreams];
  }
  return out;
}

/** Lines of stderr kept per service for the startup diagnosis. */
const STDERR_TAIL = 20;
/** Output lines kept per service for stack correlation (SPEC §8.3). */
const OUTPUT_LINES = 2_000;

export interface LoopbackHealthCheck {
  readonly check: HealthCheck;
  /** Closes the pooled clients. */
  close(): Promise<void>;
}

/**
 * Health checks for launched services, through SafeHttpClient restricted to loopback. The
 * launcher probes the endpoint it owns by its literal address (`http://127.0.0.1:<port>` or
 * `http://[::1]:<port>`) while the published origin stays `http://localhost:<port>`; each probed
 * origin gets its own client that allows exactly that origin.
 */
export function createLoopbackHealthCheck(): LoopbackHealthCheck {
  const clients = new Map<string, SafeHttpClient>();
  return {
    async check(url, signal) {
      const origin = normaliseOrigin(url);
      let client = clients.get(origin);
      if (client === undefined) {
        client = new SafeHttpClient({
          allowedOrigins: new OriginSet([origin]),
          loopbackOnly: true,
        });
        clients.set(origin, client);
      }
      const response = await client.get(url, { signal });
      return { status: response.status };
    },
    async close() {
      const open = [...clients.values()];
      clients.clear();
      await Promise.allSettled(open.map((client) => client.close()));
    },
  };
}

/** Fingerprint of the cached analysis for this root, if any (SPEC §3.4). */
function cachedFingerprint(db: DatabaseService, root: string): string | undefined {
  const row = db.db
    .select({ fingerprint: projects.fingerprint, analysis: projects.analysisJson })
    .from(projects)
    .where(eq(projects.path, root))
    .get();
  return row?.analysis === null || row === undefined ? undefined : row.fingerprint;
}
