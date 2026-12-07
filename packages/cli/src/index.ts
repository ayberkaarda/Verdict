import { createInterface } from 'node:readline/promises';
import { Command, CommanderError, Option } from 'commander';
import { createEngineHandlers, ENGINE_VERSION, exportSpecs } from '@verdict/core';
import {
  ENGINE_EVENT_METHOD,
  encodeFrame,
  PROVISIONING_PROGRESS_METHOD,
  type RunEvent,
} from '@verdict/shared';
import { redirectConsoleToStderr } from './console-guard.js';
import { checkDatabase, openDataDirDatabase } from './db-check.js';
import { runEngine, STDIO_LLM_FALLBACK, warnNoFallbackAnswer } from './engine.js';
import { defaultDataDir, RUN_EXIT_CODES, runCommand } from './run.js';
import { registerExportCommand } from './export.js';
import { registerMcpCommand } from './mcp/index.js';

export { runEngine, STDIO_LLM_FALLBACK, warnNoFallbackAnswer, type EngineIo } from './engine.js';
export { redirectConsoleToStderr } from './console-guard.js';
export {
  checkDatabase,
  databasePath,
  DATABASE_FILE_NAME,
  listTables,
  openDataDirDatabase,
} from './db-check.js';
export {
  defaultDataDir,
  FAIL_ON_VALUES,
  RUN_EXIT_CODES,
  runCommand,
  runExitCode,
  type FailOn,
  type RunCommandIo,
  type RunCommandOptions,
  type RunStages,
} from './run.js';
export {
  EXPORT_EXIT_CODES,
  exportCommand,
  registerExportCommand,
  type ExportCommandIo,
  type ExportCommandOptions,
  type SpecExporter,
} from './export.js';
export {
  buildLlmStage,
  childEnvironment,
  parseRoleFlag,
  type LlmFlags,
  type LlmIo,
} from './llm.js';
export {
  buildAuthStage,
  TEST_PASSWORD_VARIABLE,
  TEST_USERNAME_VARIABLE,
  type AuthFlags,
} from './auth.js';
export const CLI_VERSION = ENGINE_VERSION;

/** Runs still emitting events; the engine waits for them to finish teardown on shutdown. */
const SHUTDOWN_WAIT_MS = 3_000;

function trackRuns(): {
  readonly onEvent: (event: RunEvent, runId: string) => void;
  readonly settled: () => Promise<void>;
} {
  const active = new Set<string>();
  let idle: (() => void) | undefined;
  return {
    onEvent(event, runId) {
      if (event.type === 'run_finished') {
        active.delete(runId);
        if (active.size === 0) idle?.();
      } else {
        active.add(runId);
      }
    },
    settled() {
      if (active.size === 0) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
        idle = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
  };
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name('verdict')
    .description('Verdict command line')
    .version(CLI_VERSION, '--version', 'print the engine version');

  program
    .command('engine')
    .description('run the engine')
    .requiredOption('--stdio', 'serve NDJSON JSON-RPC over stdin/stdout')
    .requiredOption('--data-dir <dir>', 'directory holding the database file')
    .action(async (options: { dataDir: string }) => {
      // main.ts already did this before loading dependencies; repeat for programmatic callers.
      redirectConsoleToStderr();
      let database;
      try {
        database = openDataDirDatabase(options.dataDir);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`engine: cannot open the database: ${detail}\n`);
        process.exit(1);
      }
      const controller = new AbortController();
      process.once('SIGTERM', () => {
        controller.abort();
      });
      process.once('SIGINT', () => {
        controller.abort();
      });
      // Runs are cancelled once the protocol loop ends (shutdown, end of stdin or a signal).
      const runsStop = new AbortController();
      const runs = trackRuns();
      let code: number;
      try {
        code = await runEngine({
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
          handlers: createEngineHandlers({
            db: database,
            engineVersion: ENGINE_VERSION,
            runs: {
              dataDir: options.dataDir,
              signal: runsStop.signal,
              // A run whose model provider cannot be used waits for the desktop's answer
              // (continue without a model, or stop); none before its deadline continues it,
              // with a warning on stderr.
              confirmLlmFallback: STDIO_LLM_FALLBACK,
              onLlmFallbackTimeout: warnNoFallbackAnswer(process.stderr),
              openApiApproval: 'answer',
              probeAuthorisation: 'answer',
              onEvent: (event, seq, runId) => {
                runs.onEvent(event, runId);
                // Run events are JSON-RPC notifications; each frame is one write, so frames
                // never interleave with responses.
                process.stdout.write(
                  encodeFrame({
                    jsonrpc: '2.0',
                    method: ENGINE_EVENT_METHOD,
                    params: { runId, seq, event },
                  }),
                );
              },
            },
            provisioning: {
              // Browser download progress is a notification too (SPEC §1.2).
              onProgress: (params) => {
                process.stdout.write(
                  encodeFrame({ jsonrpc: '2.0', method: PROVISIONING_PROGRESS_METHOD, params }),
                );
              },
            },
          }),
          signal: controller.signal,
        });
        runsStop.abort();
        await runs.settled();
      } finally {
        database.close();
      }
      process.exit(code);
    });

  program
    .command('run')
    .exitOverride((error) => {
      const code = error.exitCode === 0 ? 0 : RUN_EXIT_CODES.failed;
      throw new CommanderError(code, error.code, error.message);
    })
    .description(
      'discover, launch, crawl and smoke-test a project, or an app that is already running',
    )
    .argument('[path]', 'project folder (managed launch, or read-only discovery with --attach)')
    .option('--attach <url>', 'test an app that is already running at this URL')
    .addOption(
      new Option('--mode <mode>', 'run depth')
        .choices(['quick', 'standard', 'deep'])
        .default('quick'),
    )
    .option('--json', 'print the RunEvent stream as NDJSON; the last line is run_finished')
    .option('--trust-workspace', "trust the folder: install and launch run the project's code")
    .option(
      '--yes',
      'confirm highlighted scripts and a non-loopback attach (grants neither trust nor reuse)',
    )
    .option(
      '--reuse-unidentified <listener>',
      'test a server Verdict cannot identify that holds this listener: service=<name> or port=<n> (repeat for each)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option('--allow-non-loopback', 'permit a non-loopback --attach URL (still confirmed per run)')
    .option(
      '--planner <profile[:model]>',
      'provider profile and model for planning and generation (default: the stored role)',
    )
    .option(
      '--analyzer <profile[:model]>',
      'provider profile and model for failure analysis (default: the stored role)',
    )
    .option(
      '--allow-cloud-provider <origin>',
      'allow sending redacted prompts to this exact cloud provider origin for this run (repeat for each)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option(
      '--allow-audit-registry <origin>',
      'allow a Standard or Deep run to send dependency names and versions to this exact registry origin (repeat for each)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option(
      '--allow-probes <origin>',
      'allow security probes against this loopback origin in a Deep run (repeat for each)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option('--no-llm', 'run without the LLM: smoke tests only')
    .option(
      '--login-spec <path>',
      'JSON login page for tests that require authentication; credentials come from VERDICT_TEST_USERNAME and VERDICT_TEST_PASSWORD',
    )
    .option(
      '--fail-on <priority>',
      'exit with 1 when a test of this priority or higher fails: p0 or p1',
      'p0',
    )
    .option(
      '--approve-openapi <operation>',
      'approve this OpenAPI GET operation ("GET /path") of an attached or reused service (repeat for each)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option(
      '--approve-openapi-all-parameterless',
      'approve every OpenAPI GET operation without parameters of an attached or reused service',
    )
    .option('--data-dir <dir>', 'directory holding the database and run evidence')
    .action(
      async (
        path: string | undefined,
        options: {
          attach?: string;
          mode: string;
          json?: boolean;
          trustWorkspace?: boolean;
          yes?: boolean;
          reuseUnidentified: string[];
          allowNonLoopback?: boolean;
          dataDir?: string;
          planner?: string;
          analyzer?: string;
          allowCloudProvider: string[];
          allowAuditRegistry: string[];
          allowProbes: string[];
          llm: boolean;
          loginSpec?: string;
          failOn: string;
          approveOpenapi: string[];
          approveOpenapiAllParameterless?: boolean;
        },
      ) => {
        const interactive = process.stdin.isTTY;
        const readline = interactive
          ? createInterface({ input: process.stdin, output: process.stderr })
          : undefined;
        // Several origins can need approval at once. Readline takes one question at a time.
        let pendingQuestion = Promise.resolve();
        const ask =
          readline === undefined
            ? undefined
            : (question: string) => {
                const answer = pendingQuestion.then(() => readline.question(question));
                pendingQuestion = answer.then(
                  () => undefined,
                  () => undefined,
                );
                return answer;
              };
        // The first Ctrl+C cancels the run. Later ones must not end the process while it stops
        // what the run started: the handler stays installed until the engine reports the run
        // done (teardown finished or its deadline passed).
        const controller = new AbortController();
        const onSigint = (): void => {
          if (controller.signal.aborted) {
            process.stderr.write(
              'verdict: still stopping the processes this run started; this ends by its deadline\n',
            );
            return;
          }
          controller.abort();
        };
        process.on('SIGINT', onSigint);
        let code: number;
        try {
          code = await runCommand(
            {
              path,
              attach: options.attach,
              mode: options.mode,
              json: options.json === true,
              trustWorkspace: options.trustWorkspace === true,
              yes: options.yes === true,
              reuseUnidentified: options.reuseUnidentified,
              allowNonLoopback: options.allowNonLoopback === true,
              dataDir: options.dataDir ?? defaultDataDir(),
              planner: options.planner,
              analyzer: options.analyzer,
              allowCloudProvider: options.allowCloudProvider,
              allowAuditRegistry: options.allowAuditRegistry,
              allowProbes: options.allowProbes,
              noLlm: !options.llm,
              loginSpec: options.loginSpec,
              failOn: options.failOn,
              approveOpenApi: options.approveOpenapi,
              approveOpenApiParameterless: options.approveOpenapiAllParameterless === true,
            },
            {
              stdout: process.stdout,
              stderr: process.stderr,
              ask,
              signal: controller.signal,
            },
          );
        } finally {
          readline?.close();
          process.removeListener('SIGINT', onSigint);
        }
        // Let a piped NDJSON stream drain before exiting.
        await new Promise<void>((done) =>
          process.stdout.write('', () => {
            done();
          }),
        );
        process.exit(code);
      },
    );

  registerMcpCommand(program);
  registerExportCommand(program, exportSpecs);

  const db = program.command('db').description('database tools');
  db.command('check')
    .description('open and migrate the database, then print its tables as JSON')
    .requiredOption('--data-dir <dir>', 'directory holding the database file')
    .action((options: { dataDir: string }) => {
      process.stdout.write(`${JSON.stringify(checkDatabase(options.dataDir))}\n`);
    });
  return program;
}
