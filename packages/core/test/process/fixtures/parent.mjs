// Spawns a listening grandchild, waits long enough for two tracker samples, then exits so the
// grandchild is re-parented (ADR-0004 acceptance test).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [infoFile, waitMs = '1200'] = process.argv.slice(2);
const grandchild = spawn(
  process.execPath,
  [fileURLToPath(new URL('./grandchild.mjs', import.meta.url)), infoFile],
  {
    stdio: 'ignore',
    windowsHide: true,
    // Leave the parent's process group (Linux) and libuv's kill-on-close job (Windows), so the
    // grandchild outlives its parent and only per-PID teardown can reach it.
    detached: true,
  },
);
grandchild.unref();
setTimeout(() => process.exit(0), Number(waitMs));
