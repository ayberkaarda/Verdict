// `verdict export <runId> | --latest --out <dir>`: writes the specs a run executed as Playwright
// `.spec.ts` files (PHASES Phase 4, SpecExporter), against the origin the run tested. With
// `--share`, it writes a read-only report bundle instead (SPEC §9.8).
import type { Writable } from 'node:stream';
import type { Command } from 'commander';
import { createEngineHandlers, RunStore } from '@verdict/core';
import type { TestSpec } from '@verdict/shared';
import { TEST_PASSWORD_VARIABLE, TEST_USERNAME_VARIABLE } from './auth.js';
import { openDataDirDatabase } from './db-check.js';
import { defaultDataDir } from './run.js';

/**
 * The exporter: one `.spec.ts` per spec plus a Playwright config, all inside `outDir`. Specs it
 * cannot express (OpenAPI `api_get` specs) come back in `skipped` with the reason.
 */
export type SpecExporter = (
  specs: readonly TestSpec[],
  options: { baseUrl: string; outDir: string },
) => Promise<{
  files: string[];
  skipped?: readonly { readonly slug: string; readonly reason: string }[];
}>;

export interface ExportCommandOptions {
  readonly runId?: string | undefined;
  readonly latest: boolean;
  readonly share?: boolean;
  readonly out: string;
  readonly dataDir: string;
}

export interface ExportCommandIo {
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly exportSpecs: SpecExporter;
}

/**
 * Exit codes of `verdict export`: `0` when a report or at least one spec was written, `2` when
 * nothing could be exported or the export failed. Skipped specs are listed on stderr.
 */
export const EXPORT_EXIT_CODES = Object.freeze({ exported: 0, failed: 2 });

/** Resolves the selected run and exports its specs or report. Resolves to the exit code. */
export async function exportCommand(
  options: ExportCommandOptions,
  io: ExportCommandIo,
): Promise<number> {
  const fail = (text: string): number => {
    io.stderr.write(`verdict: ${text}\n`);
    return EXPORT_EXIT_CODES.failed;
  };
  if ((options.runId === undefined) === !options.latest) {
    return fail('give either a run id or --latest');
  }
  let db;
  try {
    db = openDataDirDatabase(options.dataDir);
  } catch (error) {
    return fail(
      `cannot open the database: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const store = new RunStore(db);
    const runId = options.latest ? store.latestRunId() : (options.runId ?? null);
    if (runId === null) return fail('there is no run to export');
    if (options.share === true) {
      const extraSecrets = [
        process.env[TEST_USERNAME_VARIABLE]?.trim(),
        process.env[TEST_PASSWORD_VARIABLE],
      ].filter((value): value is string => value !== undefined && value !== '');
      const handlers = createEngineHandlers({
        db,
        runs: { dataDir: options.dataDir, extraSecrets },
      });
      const result = await handlers['engine.runs.share']({ runId, destination: options.out });
      if (!result.ok) return fail(result.message);
      for (const file of result.files) io.stdout.write(`${file.path}\n`);
      return EXPORT_EXIT_CODES.exported;
    }
    const run = store.runSpecs(runId);
    if (run === null) return fail(`run ${runId} not found`);
    if (run.baseUrl === null) return fail(`run ${runId} has no origin to export against`);
    if (run.specs.length === 0) return fail(`run ${runId} executed no specs`);
    const { files, skipped = [] } = await io.exportSpecs(run.specs, {
      baseUrl: run.baseUrl,
      outDir: options.out,
    });
    for (const file of files) io.stdout.write(`${file}\n`);
    for (const entry of skipped) {
      io.stderr.write(`verdict: not exported: ${entry.slug} (${entry.reason})\n`);
    }
    const exported = run.specs.length - skipped.length;
    if (exported <= 0) return fail(`no spec of run ${runId} could be exported`);
    io.stderr.write(
      `verdict: exported ${String(exported)} spec(s) of run ${runId}; run them with npx playwright test\n`,
    );
    return EXPORT_EXIT_CODES.exported;
  } catch (error) {
    return fail(`export failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db.close();
  }
}

/** Registers `verdict export` on the program with the given exporter. */
export function registerExportCommand(program: Command, exportSpecs: SpecExporter): void {
  program
    .command('export')
    .description("write a run's Playwright specs or a read-only redacted report")
    .argument('[runId]', 'the run to export')
    .option('--latest', 'export the most recent run')
    .option('--share', 'write a redacted HTML and JSON report')
    .requiredOption('--out <dir>', 'output directory (an existing absolute directory for --share)')
    .option('--data-dir <dir>', 'directory holding the database')
    .action(
      async (
        runId: string | undefined,
        options: { latest?: boolean; share?: boolean; out: string; dataDir?: string },
      ) => {
        const code = await exportCommand(
          {
            runId,
            latest: options.latest === true,
            share: options.share === true,
            out: options.out,
            dataDir: options.dataDir ?? defaultDataDir(),
          },
          { stdout: process.stdout, stderr: process.stderr, exportSpecs },
        );
        process.exitCode = code;
      },
    );
}
