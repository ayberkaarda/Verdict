import { spawn } from 'node:child_process';
import { join } from 'node:path';

const CALL_TIMEOUT_MS = 30_000;

/**
 * Calls one engine method over the stdio protocol (`verdict engine --stdio`): one request frame,
 * the matching response, then the engine is stopped. The data directory must not be in use by a
 * run.
 */
export async function engineCall(
  root: string,
  dataDir: string,
  method: string,
  params: unknown,
): Promise<unknown> {
  const child = spawn(
    process.execPath,
    [join(root, 'packages', 'cli', 'dist', 'main.js'), 'engine', '--stdio', '--data-dir', dataDir],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const stderr: string[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => stderr.push(chunk));
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`engine call ${method} timed out: ${stderr.join('').slice(-300)}`));
      }, CALL_TIMEOUT_MS);
      let pending = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        pending += chunk;
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          const text = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
          if (text === '') continue;
          const frame = JSON.parse(text) as { id?: unknown; result?: unknown; error?: unknown };
          if (frame.id !== 1) continue;
          clearTimeout(timer);
          if (frame.error !== undefined) {
            reject(new Error(`engine call ${method} failed: ${JSON.stringify(frame.error)}`));
          } else resolve(frame.result);
        }
      });
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        reject(
          new Error(`engine exited before answering ${method}: ${stderr.join('').slice(-300)}`),
        );
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`);
    });
  } finally {
    child.stdin.end();
    child.kill();
  }
}
