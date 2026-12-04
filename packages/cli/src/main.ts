#!/usr/bin/env node
import { createProgram } from './index.js';

// `pnpm start -- <args>` forwards the `--` separator; drop it so options still parse.
const argv = process.argv.slice(2);
const args = argv[0] === '--' ? argv.slice(1) : argv;

await createProgram().parseAsync(args, { from: 'user' });
