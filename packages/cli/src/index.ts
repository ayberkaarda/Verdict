import { Command } from 'commander';
import { createEngineHandlers, ENGINE_VERSION } from '@verdict/core';
import { redirectConsoleToStderr } from './console-guard.js';
import { checkDatabase, openDataDirDatabase } from './db-check.js';
import { runEngine } from './engine.js';

export { runEngine, type EngineIo } from './engine.js';
export { redirectConsoleToStderr } from './console-guard.js';
export {
  checkDatabase,
  databasePath,
  DATABASE_FILE_NAME,
  listTables,
  openDataDirDatabase,
} from './db-check.js';
export const CLI_VERSION = ENGINE_VERSION;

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
      let code: number;
      try {
        code = await runEngine({
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
          handlers: createEngineHandlers({ db: database, engineVersion: ENGINE_VERSION }),
          signal: controller.signal,
        });
      } finally {
        database.close();
      }
      process.exit(code);
    });

  const db = program.command('db').description('database tools');
  db.command('check')
    .description('open and migrate the database, then print its tables as JSON')
    .requiredOption('--data-dir <dir>', 'directory holding the database file')
    .action((options: { dataDir: string }) => {
      process.stdout.write(`${JSON.stringify(checkDatabase(options.dataDir))}\n`);
    });
  return program;
}
