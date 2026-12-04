// CommandPolicy (SPEC §4.4, §4.5): the only way Verdict spawns project commands.
//
// Only `npm | pnpm | yarn | bun` × `install | run <script> | start | dev`, only for a trusted
// workspace, only with a script that exists in the service's package.json and matches the
// script-name pattern, and only through a package manager resolved to an absolute path outside the
// workspace. Script bodies are shown, and highlighted ones confirmed, but scanning them is not a
// security boundary.

import path from 'node:path';
import { assertValidScriptName, cmdShimSpawnSpec, type SpawnSpec } from './command-line.js';
import type { ConfirmationPort } from './confirmation.js';
import { PolicyViolationError } from './errors.js';
import {
  PACKAGE_MANAGERS,
  resolvePackageManager,
  type PackageManagerName,
  type ResolvedPackageManager,
} from './executable-resolver.js';
import type { PathPolicy } from './path-policy.js';

export type CommandVerb = 'install' | 'run' | 'start' | 'dev';

const VERBS: ReadonlySet<string> = new Set<CommandVerb>(['install', 'run', 'start', 'dev']);

export interface CommandRequest {
  readonly pm: PackageManagerName;
  readonly verb: CommandVerb;
  /** Required for `run`; `dev` and `start` imply the script of the same name. */
  readonly script?: string;
  /** Service directory, absolute or relative to the workspace root. */
  readonly cwd: string;
}

export interface PreparedCommand extends SpawnSpec {
  /** Canonical working directory inside the workspace. */
  readonly cwd: string;
  readonly launcher: ResolvedPackageManager;
  /** Verb tokens after the executable, e.g. `['run', 'dev']`. */
  readonly tokens: readonly string[];
  /** Human-readable command for the launch plan and logs. */
  readonly display: string;
  /** The script that will run, shown to the user as information. */
  readonly script: { readonly name: string; readonly body: string; readonly markers: readonly string[] } | undefined;
}

export interface WorkspaceTrustCheck {
  isTrusted(canonicalRoot: string): boolean | Promise<boolean>;
}

export interface CommandPolicyOptions {
  readonly paths: PathPolicy;
  readonly trust: WorkspaceTrustCheck;
  readonly confirm: ConfirmationPort;
  /** Environment used for PATH lookup. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Directory treated as current during PATH lookup. Default `process.cwd()`. */
  readonly cwd?: string;
}

const RISK_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['rm', /\brm\b/],
  ['curl', /\bcurl\b/],
  ['sudo', /\bsudo\b/],
  ['|', /\|/],
  [';', /;/],
  ['&&', /&&/],
];

/** Markers that are highlighted in the confirmation. Information only, not a security check. */
export function scriptRiskMarkers(body: string): string[] {
  return RISK_MARKERS.filter(([, pattern]) => pattern.test(body)).map(([marker]) => marker);
}

/** Verb tokens for a request; `dev` is `run dev` for every manager. */
export function verbTokens(verb: CommandVerb, script: string | undefined): string[] {
  switch (verb) {
    case 'install':
      return ['install'];
    case 'start':
      return ['start'];
    case 'dev':
      return ['run', 'dev'];
    case 'run':
      if (script === undefined) {
        throw new PolicyViolationError('invalid_command', '"run" needs a script name');
      }
      assertValidScriptName(script);
      return ['run', script];
  }
}

function scriptFor(verb: CommandVerb, script: string | undefined): string | undefined {
  if (verb === 'dev') return 'dev';
  if (verb === 'start') return 'start';
  if (verb === 'run') return script;
  return undefined;
}

function quoteForDisplay(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

export class CommandPolicy {
  readonly paths: PathPolicy;
  private readonly options: CommandPolicyOptions;
  private readonly resolved = new Map<PackageManagerName, Promise<ResolvedPackageManager>>();

  constructor(options: CommandPolicyOptions) {
    this.paths = options.paths;
    this.options = options;
  }

  /** Resolves (once per run) where a package manager lives, outside the workspace. */
  resolvePackageManager(pm: PackageManagerName): Promise<ResolvedPackageManager> {
    if (!PACKAGE_MANAGERS.includes(pm)) {
      return Promise.reject(
        new PolicyViolationError('invalid_command', 'package manager is not allowlisted'),
      );
    }
    let pending = this.resolved.get(pm);
    if (pending === undefined) {
      pending = resolvePackageManager(pm, {
        workspaceRoot: this.paths.root,
        ...(this.options.env === undefined ? {} : { env: this.options.env }),
        ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
        ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
      });
      void pending.catch(() => this.resolved.delete(pm));
      this.resolved.set(pm, pending);
    }
    return pending;
  }

  /** Validates a request and returns exactly what may be spawned (with `shell: false`). */
  async prepare(request: CommandRequest): Promise<PreparedCommand> {
    if (!(await this.options.trust.isTrusted(this.paths.root))) {
      throw new PolicyViolationError(
        'workspace_untrusted',
        'managed launch requires a trusted workspace; attach mode works without trust',
      );
    }
    if (!PACKAGE_MANAGERS.includes(request.pm) || !VERBS.has(request.verb)) {
      throw new PolicyViolationError('invalid_command', 'command is not allowlisted');
    }
    if (request.verb !== 'run' && request.script !== undefined && request.script !== request.verb) {
      throw new PolicyViolationError('invalid_command', `"${request.verb}" takes no script name`);
    }
    const tokens = verbTokens(request.verb, request.script);
    const cwd = await this.paths.resolveDirectory(request.cwd);

    const scriptName = scriptFor(request.verb, request.script);
    let script: PreparedCommand['script'];
    if (scriptName !== undefined) {
      assertValidScriptName(scriptName);
      const body = await this.readScript(cwd, scriptName);
      const markers = scriptRiskMarkers(body);
      if (markers.length > 0) {
        const approved = await this.options.confirm.confirm({
          kind: 'risky-script',
          cwd,
          script: scriptName,
          body,
          markers,
        });
        if (!approved) {
          throw new PolicyViolationError('script_declined', `script "${scriptName}" was not confirmed`);
        }
      }
      script = { name: scriptName, body, markers };
    }

    const launcher = await this.resolvePackageManager(request.pm);
    const spec = this.spawnSpec(launcher, tokens);
    return {
      ...spec,
      cwd,
      launcher,
      tokens,
      script,
      display: [spec.file, ...spec.args].map(quoteForDisplay).join(' '),
    };
  }

  private spawnSpec(launcher: ResolvedPackageManager, tokens: readonly string[]): SpawnSpec {
    switch (launcher.kind) {
      case 'executable':
        return { file: launcher.executable, args: [...tokens], windowsVerbatimArguments: false };
      case 'node-entry':
        return {
          file: launcher.node,
          args: [launcher.entry, ...tokens],
          windowsVerbatimArguments: false,
        };
      case 'cmd-shim':
        return cmdShimSpawnSpec(launcher.shimPath, tokens, this.options.env ?? process.env);
    }
  }

  private async readScript(cwd: string, name: string): Promise<string> {
    const text = await this.paths.readFile(path.join(cwd, 'package.json'), { maxBytes: 1024 * 1024 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new PolicyViolationError('script_not_found', 'package.json is not valid JSON', {
        cause: error,
      });
    }
    const scripts =
      typeof parsed === 'object' && parsed !== null && 'scripts' in parsed ? parsed.scripts : undefined;
    const body =
      typeof scripts === 'object' && scripts !== null && Object.hasOwn(scripts, name)
        ? (scripts as Record<string, unknown>)[name]
        : undefined;
    if (typeof body !== 'string') {
      throw new PolicyViolationError(
        'script_not_found',
        `script "${name}" does not exist in ${this.paths.relative(cwd) || '.'}/package.json`,
      );
    }
    return body;
  }
}
