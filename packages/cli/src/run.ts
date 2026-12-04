import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import {
  createDefaultStages,
  createEngineHandlers,
  realpathNative,
  type DefaultStagesOptions,
  type EngineHandlerOptions,
  type SecretStore,
} from '@verdict/core';
import {
  RunModeSchema,
  type RunEvent,
  type RunSummary,
  type RunTarget,
  type WorkspaceTrustStatus,
} from '@verdict/shared';
import { openDataDirDatabase } from './db-check.js';
import { buildAuthStage } from './auth.js';
import { buildLlmStage, childEnvironment, type LlmFlags } from './llm.js';

type EngineRunOptions = NonNullable<EngineHandlerOptions['runs']>;
export type RunStages = NonNullable<EngineRunOptions['stages']>;
type ConfirmationPort = NonNullable<EngineRunOptions['confirm']>;

/** Exit codes of `verdict run`. A partial report is still a completed run. */
export const RUN_EXIT_CODES = Object.freeze({ completed: 0, failed: 2, cancelled: 130 });

export interface RunCommandOptions {
  readonly path?: string | undefined;
  readonly attach?: string | undefined;
  readonly mode: string;
  readonly json: boolean;
  readonly trustWorkspace: boolean;
  /** Approves highlighted scripts and a non-loopback attach; never the reuse of a listener. */
  readonly yes: boolean;
  /**
   * Listeners Verdict cannot identify that may be reused (SPEC §3.4), each `service=<name>` or
   * `port=<n>`. Each one covers only the listener it names.
   */
  readonly reuseUnidentified?: readonly string[] | undefined;
  readonly allowNonLoopback: boolean;
  readonly dataDir: string;
  /** `--planner <profile[:model]>`; default: the role stored by the desktop app. */
  readonly planner?: string | undefined;
  /** `--analyzer <profile[:model]>`; default: the role stored by the desktop app. */
  readonly analyzer?: string | undefined;
  /** `--allow-cloud-provider <origin>`, repeatable; each grants exactly one origin. */
  readonly allowCloudProvider?: readonly string[] | undefined;
  /** `--no-llm`: smoke tests only. */
  readonly noLlm?: boolean | undefined;
  /**
   * `--login-spec <path>`: the login page for specs that require authentication; the
   * credentials come from VERDICT_TEST_USERNAME and VERDICT_TEST_PASSWORD.
   */
  readonly loginSpec?: string | undefined;
}

export interface RunCommandIo {
  /** NDJSON events with `--json`, a readable log otherwise. */
  readonly stdout: Writable;
  /** Prompts, refusals and diagnostics. */
  readonly stderr: Writable;
  /** Asks a question in a TTY; undefined when nobody can answer. */
  readonly ask?: ((question: string) => Promise<string>) | undefined;
  /** Aborting (Ctrl+C) cancels the run. */
  readonly signal?: AbortSignal | undefined;
  /**
   * The process environment (default `process.env`): provider API keys besides the keyring and
   * the test credentials are read from it, and managed launches inherit it without them.
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Builds the stages over this run's database and launch environment (tests). */
  readonly createStages?: ((options: DefaultStagesOptions) => RunStages) | undefined;
  /** Opens the OS keyring for provider keys; default `createSecretStore()`. */
  readonly secrets?: (() => Promise<SecretStore>) | undefined;
  /** Overrides for tests and tuning (stages, budgets, workers). */
  readonly engine?: Partial<
    Omit<EngineRunOptions, 'dataDir' | 'onEvent' | 'onRunDone' | 'confirm'>
  >;
}

/** The directory the desktop app uses (Tauri's app data directory), shared with the CLI. */
export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const id = 'dev.verdict.desktop';
  if (platform === 'win32')
    return join(env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), id);
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', id);
  return join(env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share'), id);
}

const yes = (answer: string): boolean => /^\s*y(?:es)?\s*$/i.test(answer);

/** The listeners `--reuse-unidentified` approves, by service name and by port. */
interface ReuseApprovals {
  readonly services: ReadonlySet<string>;
  readonly ports: ReadonlySet<number>;
}

/** Parses `--reuse-unidentified` values; returns the first invalid one as a string. */
export function parseReuseApprovals(values: readonly string[]): ReuseApprovals | string {
  const services = new Set<string>();
  const ports = new Set<number>();
  for (const value of values) {
    const service = /^service=(.+)$/.exec(value.trim())?.[1];
    const port = /^port=(\d{1,5})$/.exec(value.trim())?.[1];
    if (service !== undefined) services.add(service);
    else if (port !== undefined && Number(port) >= 1 && Number(port) <= 65_535) {
      ports.add(Number(port));
    } else return value;
  }
  return { services, ports };
}

function line(stream: Writable, text: string): void {
  stream.write(`${text}\n`);
}

/** `verdict run <path> | --attach <url>`. Resolves to the process exit code. */
export async function runCommand(options: RunCommandOptions, io: RunCommandIo): Promise<number> {
  const { stdout, stderr } = io;
  const fail = (text: string): number => {
    line(stderr, `verdict: ${text}`);
    return RUN_EXIT_CODES.failed;
  };
  if (options.path === undefined && options.attach === undefined) {
    return fail('give a project folder or --attach <url>');
  }
  const mode = RunModeSchema.safeParse(options.mode);
  if (!mode.success) return fail(`unknown mode "${options.mode}" (quick, standard or deep)`);
  const reuse = parseReuseApprovals(options.reuseUnidentified ?? []);
  if (typeof reuse === 'string') {
    return fail(
      `--reuse-unidentified takes service=<name> or port=<n>, one listener each; got "${reuse}"`,
    );
  }
  const projectPath = options.path === undefined ? undefined : resolve(options.path);
  let target: RunTarget =
    options.attach === undefined
      ? { kind: 'managed', projectPath: projectPath ?? '' }
      : {
          kind: 'attach',
          url: options.attach,
          ...(projectPath === undefined ? {} : { projectPath }),
        };

  // `--yes` covers highlighted scripts only. Testing whatever else holds a service's port needs
  // its own explicit consent for that listener: `--reuse-unidentified service=<name>|port=<n>`,
  // or a yes to this very question in a TTY. Consent for one listener never covers another.
  // The engine redacts the script name and body before they reach this port.
  const confirm: ConfirmationPort = {
    confirm: async (request) => {
      if (request.kind === 'reuse-listener') {
        if (reuse.services.has(request.service) || reuse.ports.has(request.port)) return true;
        const port = String(request.port);
        const approved =
          io.ask !== undefined &&
          yes(
            await io.ask(
              `Port ${port} for service "${request.service}" is already in use by a process Verdict cannot identify. Reuse the app on :${port} for this run? [y/N] `,
            ),
          );
        if (!approved) {
          line(
            stderr,
            `verdict: port ${port} is held by an unidentified process (service "${request.service}"); not testing it. Free the port, or run again with --reuse-unidentified port=${port} (or service=${request.service}) to test the app that holds it.`,
          );
        }
        return approved;
      }
      if (options.yes) return true;
      if (io.ask === undefined) return false;
      return yes(
        await io.ask(
          `Script "${request.script}" in ${request.cwd} contains ${request.markers.join(', ')}:\n  ${request.body}\nRun it? [y/N] `,
        ),
      );
    },
  };

  // The command ends when the engine reports the run done (teardown finished or its deadline
  // passed), never at `run_finished` alone: the caller exits the process right after.
  const done = new Map<string, RunSummary>();
  let waiting: { readonly runId: string; resolve(summary: RunSummary): void } | undefined;
  const onRunDone = (runId: string, summary: RunSummary): void => {
    if (waiting?.runId === runId) waiting.resolve(summary);
    else done.set(runId, summary);
  };
  const whenDone = (runId: string): Promise<RunSummary> => {
    const summary = done.get(runId);
    if (summary !== undefined) return Promise.resolve(summary);
    return new Promise((resolve) => {
      waiting = { runId, resolve };
    });
  };
  // The CLI falls back to LLM-free runs automatically, with a warning (SPEC Phase 2).
  let llmWarned = false;
  const warnLlm = (message: string | null | undefined): void => {
    if (llmWarned) return;
    llmWarned = true;
    line(
      stderr,
      `verdict: warning: ${message ?? 'the LLM provider cannot be used'}; continuing without the LLM (smoke tests only)`,
    );
  };
  const onEvent = (event: RunEvent): void => {
    if (
      event.type === 'phase' &&
      event.phase === 'planning' &&
      event.status === 'skipped' &&
      event.llm?.status === 'unavailable'
    ) {
      warnLlm(event.llm.message);
    }
    if (event.type === 'run_finished' && event.summary.llm?.status === 'unavailable') {
      warnLlm(event.summary.llm.message);
    }
    if (options.json) line(stdout, JSON.stringify(event));
    else describe(stdout, event);
  };

  mkdirSync(options.dataDir, { recursive: true });
  const db = openDataDirDatabase(options.dataDir);
  try {
    const flags: LlmFlags = {
      planner: options.planner,
      analyzer: options.analyzer,
      allowCloudProvider: options.allowCloudProvider,
      noLlm: options.noLlm,
    };
    const env = io.env ?? process.env;
    const llm = await buildLlmStage(db, flags, {
      env,
      secrets: io.secrets,
      ask: io.ask,
      stderr,
    });
    if ('error' in llm) return fail(llm.error);
    const auth = await buildAuthStage({ loginSpec: options.loginSpec }, env);
    if ('error' in auth) return fail(auth.error);
    // The project's own processes get the user's environment without Verdict's own variables.
    const launchEnv = childEnvironment(env);
    const baseStages =
      io.engine?.stages ?? (io.createStages ?? createDefaultStages)({ db, env: launchEnv });
    const stages = {
      ...baseStages,
      ...(llm.stage === undefined || baseStages.llm !== undefined ? {} : { llm: llm.stage }),
      ...(auth.stage === undefined || baseStages.auth !== undefined ? {} : { auth: auth.stage }),
    };
    const handlers = createEngineHandlers({
      db,
      runs: {
        ...io.engine,
        stages,
        dataDir: options.dataDir,
        confirm,
        onEvent,
        onRunDone,
        ...(options.allowNonLoopback ? { allowNonLoopback: true } : {}),
      },
    });

    if (target.kind === 'managed') {
      const trusted = await ensureTrust(target.projectPath, options, io, handlers);
      if (typeof trusted === 'string') return fail(trusted);
      // Launch exactly the folder whose trust was checked, not whatever the path points at now.
      target = { kind: 'managed', projectPath: trusted.canonicalPath };
    }

    let started = await handlers['engine.run.start']({ target, mode: mode.data });
    if (!started.ok && started.code === 'non_loopback_refused' && options.allowNonLoopback) {
      const origin = target.kind === 'attach' ? target.url : '';
      const confirmed =
        options.yes ||
        (io.ask !== undefined &&
          yes(
            await io.ask(`${origin} is not a loopback address. Attach to it for this run? [y/N] `),
          ));
      if (confirmed) {
        started = await handlers['engine.run.start']({
          target,
          mode: mode.data,
          confirmNonLoopback: true,
        });
      }
    }
    if (!started.ok) return fail(started.message);

    const { runId } = started;
    const cancel = (): void => {
      line(stderr, 'verdict: cancelling the run');
      void handlers['engine.run.cancel']({ runId });
    };
    if (io.signal?.aborted === true) cancel();
    io.signal?.addEventListener('abort', cancel, { once: true });
    const summary = await whenDone(runId);
    io.signal?.removeEventListener('abort', cancel);
    if (!options.json) printSummary(stdout, summary);
    return RUN_EXIT_CODES[summary.status];
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    db.close();
  }
}

/**
 * SPEC §4.8: managed launch needs trust; `--trust-workspace` grants it, a TTY asks, `--yes` does
 * not. The grant and the launch are bound to the canonical folder the prompt showed: if the given
 * path resolves elsewhere by the time the answer arrives, nothing is granted.
 */
async function ensureTrust(
  path: string,
  options: RunCommandOptions,
  io: RunCommandIo,
  handlers: ReturnType<typeof createEngineHandlers>,
): Promise<{ readonly canonicalPath: string } | string> {
  const status = await handlers['engine.workspace.trustStatus']({ path });
  const changedWhileAsked = 'the folder changed while it was being trusted; run again';
  if (status.state === 'trusted') return { canonicalPath: status.canonicalPath };
  let approved = options.trustWorkspace;
  if (!approved && io.ask !== undefined) {
    io.stderr.write(trustPrompt(status));
    approved = yes(await io.ask('Trust this folder? [y/N] '));
  }
  if (!approved) {
    return status.state === 'changed'
      ? `the scripts or lockfile of ${status.canonicalPath} changed since it was trusted; review them and run again with --trust-workspace, or use --attach`
      : `${status.canonicalPath} is not trusted; managed launch runs its code. Run again with --trust-workspace, or use --attach`;
  }
  if ((await canonical(path)) !== status.canonicalPath) return changedWhileAsked;
  const granted = await handlers['engine.workspace.trust']({
    path: status.canonicalPath,
    canonicalPath: status.canonicalPath,
    scriptsHash: status.scriptsHash,
    lockfileHash: status.lockfileHash,
  });
  return granted.state === 'trusted' && granted.canonicalPath === status.canonicalPath
    ? { canonicalPath: status.canonicalPath }
    : changedWhileAsked;
}

async function canonical(path: string): Promise<string | undefined> {
  try {
    return await realpathNative(path);
  } catch {
    return undefined;
  }
}

function trustPrompt(status: WorkspaceTrustStatus): string {
  const lines = [
    '',
    `Workspace: ${status.canonicalPath}`,
    "Install and launch run this project's code with your privileges; Verdict does not sandbox it.",
  ];
  if (status.state === 'changed') {
    lines.push(
      `Changed since it was trusted: ${[
        status.scriptsChanged ? 'package.json scripts' : '',
        status.lockfileChanged ? 'lockfile' : '',
      ]
        .filter(Boolean)
        .join(' and ')}`,
    );
  }
  if (status.launchPlan !== null) {
    lines.push('Launch plan:');
    for (const service of status.launchPlan.services) {
      lines.push(`  ${service.name}: ${service.command}  (in ${service.cwd})`);
    }
  }
  if (status.scripts.length > 0) {
    lines.push('Scripts:');
    for (const script of status.scripts) {
      const where = script.package === '' ? '' : `${script.package}: `;
      const flag = script.markers.length > 0 ? `  [contains ${script.markers.join(', ')}]` : '';
      const changed = script.changed === true ? '  [changed]' : '';
      lines.push(`  ${where}${script.name} = ${script.body}${flag}${changed}`);
    }
  }
  if (status.removedScripts !== undefined && status.removedScripts.length > 0) {
    const removed = status.removedScripts.map((script) =>
      script.package === '' ? script.name : `${script.package}: ${script.name}`,
    );
    lines.push(`Removed scripts: ${removed.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function describe(out: Writable, event: RunEvent): void {
  switch (event.type) {
    case 'phase':
      if (event.status === 'started') line(out, `> ${event.phase.replace('_', ' ')}`);
      else if (event.status === 'skipped')
        line(out, `> ${event.phase.replace('_', ' ')} (skipped)`);
      return;
    case 'log':
      if (event.level !== 'info') line(out, `  ${event.level}: ${event.message}`);
      else line(out, `  ${event.message}`);
      return;
    case 'service_status':
      line(
        out,
        `  service ${event.service}: ${event.status}${event.url === undefined ? '' : ` ${event.url}`}${event.detail === undefined ? '' : ` (${event.detail})`}`,
      );
      return;
    case 'page_discovered':
      line(
        out,
        `  page ${String(event.status)} ${event.url}${event.errors > 0 ? ` (${String(event.errors)} error(s))` : ''}`,
      );
      return;
    case 'test_finished': {
      const { result } = event;
      const note = result.note === undefined ? '' : ` [${result.note}]`;
      line(
        out,
        `  test ${result.status.toUpperCase()} ${result.slug}${note}${result.errorMessage === null ? '' : `: ${result.errorMessage}`}`,
      );
      return;
    }
    case 'finding':
      line(
        out,
        `  finding ${event.finding.severity.toUpperCase()} (${event.finding.source}): ${event.finding.title}`,
      );
      return;
    default:
      return;
  }
}

function percent(value: number | null): string {
  return value === null ? 'n/a' : String(Math.round(value * 100));
}

function printSummary(out: Writable, summary: RunSummary): void {
  const seconds = (summary.metrics.totalMs / 1000).toFixed(1);
  const partial = summary.partial ? ` (partial: ${summary.partialReason ?? 'incomplete'})` : '';
  line(out, '');
  line(out, `Run ${summary.status}${partial} in ${seconds} s`);
  for (const text of summary.diagnosis) line(out, `  diagnosis: ${text}`);
  const t = summary.tests;
  line(
    out,
    `  ${String(summary.pages.length)} page(s), ${String(t.total)} test(s): ${String(t.passed)} passed, ${String(t.flaky)} flaky, ${String(t.failed)} failed, ${String(t.timeout)} timed out, ${String(t.skipped)} skipped`,
  );
  if (summary.score !== null) {
    const s = summary.score;
    line(
      out,
      `  score ${percent(s.overall)} (functional ${percent(s.functional)}, stability ${percent(s.stability)}, a11y ${percent(s.a11y)})`,
    );
  }
  const regression = summary.regression;
  if (regression !== undefined) {
    const parts = [
      `${String(regression.kept)} kept spec(s) run first`,
      `${String(regression.flaky)} flaky`,
    ];
    if (regression.healsPending > 0) {
      parts.push(`${String(regression.healsPending)} passed with heal (pending approval)`);
    }
    if (regression.healsApplied > 0) parts.push(`${String(regression.healsApplied)} healed`);
    if (regression.locatorUpdates > 0) {
      parts.push(`${String(regression.locatorUpdates)} locator update(s) needed`);
    }
    if (regression.retired > 0) parts.push(`${String(regression.retired)} retired`);
    line(out, `  regression: ${parts.join(', ')}`);
  }
  const findings = summary.findings ?? [];
  if (findings.length > 0) {
    line(out, `  ${String(findings.length)} finding(s):`);
    for (const finding of findings) {
      line(
        out,
        `    - [${finding.severity}] ${finding.title} (${finding.source}; location ${finding.location})`,
      );
    }
  }
  const llm = summary.llm;
  if (llm !== undefined && llm.status !== 'disabled') {
    const roles = llm.roles
      .map(
        (role) =>
          `${role.role} ${role.profileId}/${role.model}${role.cloud ? ' [Cloud model]' : ''}`,
      )
      .join(', ');
    const calls = Object.values(llm.calls ?? {}).reduce((sum, n) => sum + n, 0);
    line(
      out,
      `  LLM ${llm.status}: ${roles}; ${String(calls)} call(s); ${String(summary.metrics.generatedSpecs)} generated, ${String(summary.metrics.acceptedSpecs)} accepted, ${String(summary.metrics.executedSpecs)} executed`,
    );
  }
  if (summary.error !== null) line(out, `  error: ${summary.error}`);
}
