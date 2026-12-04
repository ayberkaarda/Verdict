// The stages the orchestrator drives. The real implementations wire the existing building blocks
// (ProjectAnalyzer, LaunchPlanner, AppLauncher through CommandPolicy, SafeHttpClient, the browser
// stage); tests inject fakes.

import { basename } from 'node:path';
import { eq } from 'drizzle-orm';
import type { ServiceStatus } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { projects } from '../db/schema.js';
import { OriginSet, normaliseOrigin } from '../network/origin-set.js';
import { SafeHttpClient } from '../network/safe-http-client.js';
import { CommandPolicy, type WorkspaceTrustCheck } from '../policy/command-policy.js';
import type { ConfirmationPort } from '../policy/confirmation.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { AppLauncher, type HealthCheck } from '../process/app-launcher.js';
import { createProcessTable } from '../process/process-table.js';
import type { ProcessTable } from '../process/types.js';
import { planLaunch } from '../project/launch-planner.js';
import { analyzeProject } from '../project/project-analyzer.js';
import type { LaunchPlan } from '../project/types.js';
import type { Redactor } from '../security/redactor.js';
import { playwrightBrowserStage, type BrowserStage } from './browser-stage.js';
import { readDotEnvSecrets } from './run-helpers.js';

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
  readonly status: 'up' | 'reused' | 'failed';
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
}

/** Owns the processes of one managed run. `teardown` is safe to call while `launch` is pending. */
export interface AppStage {
  launch(signal: AbortSignal): Promise<readonly StartedService[]>;
  teardown(): Promise<TeardownSummary>;
}

export interface ReachabilityResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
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
  readonly browser: BrowserStage;
}

export interface DefaultStagesOptions {
  readonly db: DatabaseService;
  /** Defaults to headless Chromium through Playwright. */
  readonly browser?: BrowserStage;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Defaults to `createProcessTable()`; disposed after teardown when created here. */
  readonly processTable?: () => ProcessTable;
}

/** The stages over the real building blocks. */
export function createDefaultStages(options: DefaultStagesOptions): RunStages {
  const { db } = options;
  const browser = options.browser ?? playwrightBrowserStage;
  return {
    browser,

    async discover({ paths }) {
      const previous = cachedFingerprint(db, paths.root);
      const analysis = await analyzeProject(paths.root, {
        readFile: (path) => paths.readFile(path),
        listDir: (path) => paths.listDir(path),
        db: db.db,
      });
      const plan = planLaunch(analysis);
      const secrets = await readDotEnvSecrets(paths, ['', ...analysis.workspaces]);
      return {
        projectName: basename(paths.root) || paths.root,
        fingerprint: analysis.fingerprint,
        cacheHit: previous === analysis.fingerprint,
        launchPlan: plan.services.length === 0 ? null : plan,
        routes: analysis.routes.map((route) => route.path),
        dynamicSecrets: secrets,
      };
    },

    createApp(input) {
      const ownTable = options.processTable === undefined;
      const table = (options.processTable ?? (() => createProcessTable(options.platform)))();
      const health = createLoopbackHealthCheck();
      const healthCheck = health.check;
      const commandPolicy = new CommandPolicy({
        paths: input.paths,
        trust: input.trust,
        confirm: input.confirm,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      });
      const launcher = new AppLauncher({
        commandPolicy,
        table,
        redactor: input.redactor,
        healthCheck,
        confirm: input.confirm,
        timeoutMs: input.timeoutMs,
        onStatus: (event) => {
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
            stderrTail: service.output.tail(20, 'stderr').map((line) => line.line),
          }));
        },
        async teardown() {
          try {
            const report = await launcher.teardown();
            return {
              survivors: report.survivors.map(({ pid, service, commandLine }) => ({
                pid,
                service,
                commandLine,
              })),
              busyPorts: report.busyPorts,
              unverifiable: report.unverifiable.length,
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
