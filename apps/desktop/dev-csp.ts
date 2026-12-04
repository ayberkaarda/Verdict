import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The Content-Security-Policy of the development renderer.
 *
 * In development the webview loads the Vite dev server, which Tauri does not wrap in its CSP, so
 * the dev server sends the header itself. It is the production policy from `tauri.conf.json`
 * with only what Vite's dev mode needs added: a per-start nonce for the inline scripts and style
 * tags Vite injects (React Refresh preamble, CSS modules), and Vite's HMR connection.
 */

/** The fixed dev server port (`build.devUrl` in tauri.conf.json). */
export const DEV_SERVER_PORT = 5173;

/** Vite's HMR sources: its WebSocket, and the dev server ping it fetches when reconnecting. */
export const HMR_SOURCES = [
  `ws://localhost:${String(DEV_SERVER_PORT)}`,
  `http://localhost:${String(DEV_SERVER_PORT)}`,
] as const;

export type CspDirectives = Readonly<Record<string, string>>;

interface TauriConfig {
  app?: { security?: { csp?: string | Record<string, string | string[]> | null } };
}

/** Parses a serialized policy (`a b; c d`) into directives. */
export function parseCsp(policy: string): CspDirectives {
  const directives: Record<string, string> = {};
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name !== undefined && name !== '') {
      directives[name] = sources.join(' ');
    }
  }
  return directives;
}

/** The production policy from a Tauri config file. */
export function productionCsp(tauriConfigPath: URL | string): CspDirectives {
  const config = JSON.parse(readFileSync(tauriConfigPath, 'utf8')) as TauriConfig;
  const csp = config.app?.security?.csp;
  if (csp === undefined || csp === null) {
    throw new Error('tauri.conf.json has no app.security.csp');
  }
  if (typeof csp === 'string') {
    return parseCsp(csp);
  }
  return Object.fromEntries(
    Object.entries(csp).map(([name, sources]) => [
      name,
      Array.isArray(sources) ? sources.join(' ') : sources,
    ]),
  );
}

/** The production policy plus the development allowances (nonce and HMR sources only). */
export function devCsp(production: CspDirectives, nonce: string): CspDirectives {
  const add = (name: string, source: string): string =>
    [production[name] ?? production['default-src'] ?? '', source].join(' ').trim();
  return {
    ...production,
    'script-src': add('script-src', `'nonce-${nonce}'`),
    'style-src': add('style-src', `'nonce-${nonce}'`),
    'connect-src': add('connect-src', HMR_SOURCES.join(' ')),
  };
}

export function serializeCsp(directives: CspDirectives): string {
  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources}`.trim())
    .join('; ');
}

/** A fresh nonce for one dev server start. */
export function createNonce(): string {
  return randomBytes(18).toString('base64');
}
