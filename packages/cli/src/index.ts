import { Command } from 'commander';
import { getEngineInfo } from '@verdict/core';

export const CLI_VERSION = '0.0.0';

export function createProgram(): Command {
  const program = new Command();
  program
    .name('verdict')
    .description(
      `Verdict command line (engine protocol ${String(getEngineInfo().protocolVersion)})`,
    )
    .version(CLI_VERSION);
  return program;
}
