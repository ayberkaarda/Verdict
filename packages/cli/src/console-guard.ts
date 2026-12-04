import { format } from 'node:util';

let redirected = false;

/**
 * Sends `console.log`, `console.info` and `console.debug` to stderr (ADR-0005). In engine mode
 * stdout carries protocol frames only, so a stray diagnostic from any dependency must not reach it.
 * Call before the engine's dependencies are loaded. Idempotent.
 */
export function redirectConsoleToStderr(stderr: NodeJS.WritableStream = process.stderr): void {
  if (redirected) return;
  redirected = true;
  const toStderr = (...args: unknown[]): void => {
    stderr.write(`${format(...args)}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}
