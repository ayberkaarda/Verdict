// Starts Next.js on a deterministic port (PORT env, default 3100).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mode = process.argv[2] ?? 'dev';
const port = process.env.PORT ?? '3100';
const bin = require.resolve('next/dist/bin/next');
const child = spawn(process.execPath, [bin, mode, '-p', port], { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
