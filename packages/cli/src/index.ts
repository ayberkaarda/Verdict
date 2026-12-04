import { Command } from 'commander';
import { ENGINE_VERSION } from '@verdict/core';
import { checkDatabase } from './db-check.js';
import { runEngine } from './engine.js';

export { runEngine, type EngineIo } from './engine.js';
export { checkDatabase, DATABASE_FILE_NAME } from './db-check.js';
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
    .action(async () => {
      const controller = new AbortController();
      process.once('SIGTERM', () => {
        controller.abort();
      });
      process.once('SIGINT', () => {
        controller.abort();
      });
      const code = await runEngine({
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        engineVersion: ENGINE_VERSION,
        signal: controller.signal,
      });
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
