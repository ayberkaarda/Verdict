#!/usr/bin/env node
import { redirectConsoleToStderr } from './console-guard.js';

// `pnpm start -- <args>` forwards the `--` separator; drop it so options still parse.
const argv = process.argv.slice(2);
const args = argv[0] === '--' ? argv.slice(1) : argv;

// In engine mode stdout is the protocol channel: guard it before any dependency is loaded.
if (args[0] === 'engine') redirectConsoleToStderr();

const { createProgram } = await import('./index.js');
await createProgram().parseAsync(args, { from: 'user' });
