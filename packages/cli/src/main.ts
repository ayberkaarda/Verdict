#!/usr/bin/env node
import { redirectConsoleToStderr } from './console-guard.js';

// `pnpm start -- <args>` forwards the `--` separator; drop it so options still parse.
const argv = process.argv.slice(2);
const args = argv[0] === '--' ? argv.slice(1) : argv;

// In engine and MCP mode stdout is the protocol channel: guard it before any dependency loads.
if (args[0] === 'engine' || args[0] === 'mcp') redirectConsoleToStderr();

const { createProgram } = await import('./index.js');
try {
  await createProgram().parseAsync(args, { from: 'user' });
} catch (error) {
  const { CommanderError } = await import('commander');
  if (!(error instanceof CommanderError)) throw error;
  process.exitCode = error.exitCode;
}
