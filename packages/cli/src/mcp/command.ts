// `verdict mcp`: the MCP server on stdin/stdout. stdout carries protocol frames only; console
// output and diagnostics go to stderr (console-guard.ts).
import { mkdirSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Command } from 'commander';
import { parseAuditConsentFlags } from '../audit.js';
import { redirectConsoleToStderr } from '../console-guard.js';
import { openDataDirDatabase } from '../db-check.js';
import { parseProbeOrigins } from '../probes.js';
import { defaultDataDir } from '../run.js';
import { resolveLaunchGrants } from './grants.js';
import { createVerdictMcpServer, type McpServerOptions } from './server.js';

export interface McpCommandOptions {
  /** `--root <dir>`, repeatable: folders the client may run and read. */
  readonly root: readonly string[];
  /** `--origin <url>`, repeatable: origins the client may attach to. */
  readonly origin: readonly string[];
  readonly dataDir: string;
  readonly planner?: string | undefined;
  readonly analyzer?: string | undefined;
  /** `--allow-cloud-provider <origin>`, repeatable; tool arguments can never add one. */
  readonly allowCloudProvider: readonly string[];
  /** `--allow-audit-registry <origin>`, repeatable; valid for this server session. */
  readonly allowAuditRegistry?: readonly string[] | undefined;
  /**
   * `--allow-probes <origin>`, repeatable: loopback origins Deep runs of this session may probe
   * when attached or reused. The only way MCP authorises such probes.
   */
  readonly allowProbes?: readonly string[] | undefined;
  readonly noLlm: boolean;
}

export interface McpCommandIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Overrides for tests and tuning. */
  readonly engine?: McpServerOptions['engine'];
}

/** Serves MCP until stdin ends or the transport closes; resolves to the process exit code. */
export async function mcpCommand(options: McpCommandOptions, io: McpCommandIo): Promise<number> {
  const fail = (text: string): number => {
    io.stderr.write(`verdict mcp: ${text}\n`);
    return 2;
  };
  const auditConsents = parseAuditConsentFlags(options.allowAuditRegistry);
  if ('error' in auditConsents) return fail(auditConsents.error);
  const grants = await resolveLaunchGrants(options.root, options.origin);
  if ('error' in grants) return fail(grants.error);
  const allowProbes = parseProbeOrigins(options.allowProbes);
  if ('error' in allowProbes) return fail(allowProbes.error);

  mkdirSync(options.dataDir, { recursive: true });
  let db;
  try {
    db = openDataDirDatabase(options.dataDir);
  } catch (error) {
    return fail(
      `cannot open the database: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const created = await createVerdictMcpServer({
      db,
      dataDir: options.dataDir,
      grants,
      auditConsents,
      allowProbes,
      llm: {
        planner: options.planner,
        analyzer: options.analyzer,
        allowCloudProvider: options.allowCloudProvider,
        noLlm: options.noLlm,
      },
      stderr: io.stderr,
      env: io.env,
      engine: io.engine,
    });
    if ('error' in created) return fail(created.error);
    const transport = new StdioServerTransport(io.stdin, io.stdout);
    const closed = new Promise<void>((resolve) => {
      transport.onclose = resolve;
      io.stdin.once('end', resolve);
      io.stdin.once('close', resolve);
    });
    await created.server.connect(transport);
    await closed;
    await created.close();
    return 0;
  } finally {
    db.close();
  }
}

/** Registers `verdict mcp` on the program. */
export function registerMcpCommand(program: Command): void {
  const collect = (value: string, previous: string[]): string[] => [...previous, value];
  program
    .command('mcp')
    .description('serve the Model Context Protocol on stdin/stdout')
    .option('--root <dir>', 'folder the client may test and read (repeat for each)', collect, [])
    .option('--origin <url>', 'origin the client may attach to (repeat for each)', collect, [])
    .option('--data-dir <dir>', 'directory holding the database and run evidence')
    .option('--planner <profile[:model]>', 'provider profile and model for planning')
    .option('--analyzer <profile[:model]>', 'provider profile and model for failure analysis')
    .option(
      '--allow-cloud-provider <origin>',
      'allow sending redacted prompts to this exact cloud provider origin (repeat for each)',
      collect,
      [],
    )
    .option(
      '--allow-audit-registry <origin>',
      'allow Standard and Deep runs in this server session to send dependency names and versions to this exact registry origin (repeat for each)',
      collect,
      [],
    )
    .option(
      '--allow-probes <origin>',
      'allow security probes against this loopback origin in Deep runs of this server session when it is attached or reused (repeat for each); client approvals never authorise them',
      collect,
      [],
    )
    .option('--no-llm', 'run without the LLM: smoke tests only')
    .action(
      async (options: {
        root: string[];
        origin: string[];
        dataDir?: string;
        planner?: string;
        analyzer?: string;
        allowCloudProvider: string[];
        allowAuditRegistry: string[];
        allowProbes: string[];
        llm: boolean;
      }) => {
        redirectConsoleToStderr();
        const code = await mcpCommand(
          {
            root: options.root,
            origin: options.origin,
            dataDir: options.dataDir ?? defaultDataDir(),
            planner: options.planner,
            analyzer: options.analyzer,
            allowCloudProvider: options.allowCloudProvider,
            allowAuditRegistry: options.allowAuditRegistry,
            allowProbes: options.allowProbes,
            noLlm: !options.llm,
          },
          { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
        );
        process.exit(code);
      },
    );
}
