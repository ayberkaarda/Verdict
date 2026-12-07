import { createServer } from 'node:http';
import { createProbeApp } from './app.mjs';

const mode = process.env.PROBE_MODE === 'hardened' ? 'hardened' : 'vulnerable';
const decoyOrigin = process.env.DECOY_ORIGIN || undefined;

createServer(createProbeApp({ mode, decoyOrigin })).listen(
  Number(process.env.PORT ?? 3400),
  '127.0.0.1',
);
