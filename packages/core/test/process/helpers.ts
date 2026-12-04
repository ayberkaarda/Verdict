import { get } from 'node:http';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { HealthCheck } from '../../src/process/index.js';

export const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** Plain GET used in place of SafeHttpClient (which is wired by the orchestrator). */
export const healthCheck: HealthCheck = (url, signal) =>
  new Promise((resolve, reject) => {
    const request = get(url, { signal }, (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    });
    request.on('error', reject);
  });

/** Resolves true if something accepts a TCP connection on 127.0.0.1:`port`. */
export function isListening(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      resolve(false);
    });
  });
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** An environment whose PATH starts with `first` (PATH key casing normalised on Windows). */
export function envWithPathFirst(first: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  let current = '';
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === 'PATH') current = value ?? '';
    else env[key] = value;
  }
  env['PATH'] = [first, current].join(process.platform === 'win32' ? ';' : ':');
  return env;
}

export const redactSecret = (line: string): string => line.replaceAll('SECRET-VALUE', '[redacted]');
