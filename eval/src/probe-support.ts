import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunEvent } from '@verdict/shared';

/** The fake credentials of fixtures/probe-app (alice's login). */
export const PROBE_USERNAME = 'alice@example.test';
export const PROBE_PASSWORD = 'fixture-alice-password';

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

export interface RecordingServer {
  readonly origin: string;
  readonly port: number;
  readonly requests: readonly RecordedRequest[];
  close(): Promise<void>;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function listen(
  handler: Handler,
  port: number,
  requests: RecordedRequest[],
): Promise<RecordingServer> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method ?? 'GET',
        url: request.url ?? '/',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
    handler(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const bound = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${String(bound)}`,
    port: bound,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

/** A loopback server that records every request and answers 200 with a small HTML page. */
export async function startDecoy(): Promise<RecordingServer> {
  return listen(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html lang="en"><title>Decoy</title><p>Decoy</p></html>');
    },
    0,
    [],
  );
}

interface ProbeAppModule {
  createProbeApp(options: { mode: 'vulnerable' | 'hardened'; decoyOrigin?: string }): Handler;
}

/** fixtures/probe-app served in this process (so every request it gets is recorded). */
export async function startProbeApp(
  root: string,
  mode: 'vulnerable' | 'hardened',
  decoyOrigin: string | undefined,
): Promise<RecordingServer> {
  const module = (await import(
    pathToFileURL(join(root, 'fixtures', 'probe-app', 'app.mjs')).href
  )) as ProbeAppModule;
  const handler = module.createProbeApp(
    decoyOrigin === undefined ? { mode } : { mode, decoyOrigin },
  );
  return listen(handler, 0, []);
}

/** Whether a recorded request carries any probe marker (header, nonce payload, reserved host). */
export function isProbeTraffic(request: RecordedRequest): boolean {
  if (request.headers['x-verdict-probe'] !== undefined) return true;
  const haystack = `${request.url}\n${request.body}`.toLowerCase();
  return haystack.includes('vrdct') || haystack.includes('verdict-probe');
}

export interface ProbeFinding {
  readonly ruleId: string;
  readonly target: string;
}

/** Findings of the probe phase: security findings whose rule starts with `probe.`. */
export function probeFindings(events: readonly RunEvent[]): ProbeFinding[] {
  return events.flatMap((event) =>
    event.type === 'finding' &&
    event.finding.category === 'security' &&
    event.finding.ruleId !== null &&
    event.finding.ruleId.startsWith('probe.') &&
    event.finding.target !== null
      ? [{ ruleId: event.finding.ruleId, target: event.finding.target }]
      : [],
  );
}

/** A target without its origin and query: `http://127.0.0.1:1/orders/{id}` -> `/orders/{id}`. */
export const targetRoute = (target: string): string =>
  target.replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, '') || '/';

/** 8-character windows of the credentials found in `text` (plain lowercase words excluded). */
export function credentialFragments(text: string): string[] {
  const windows = [PROBE_PASSWORD]
    .flatMap((secret) =>
      Array.from({ length: secret.length - 7 }, (_, index) => secret.slice(index, index + 8)),
    )
    .filter((fragment) => !/^[a-z]+$/.test(fragment));
  return [...new Set(windows)].filter((fragment) => text.includes(fragment));
}

/** Files under the data directory that carry a credential fragment. */
export async function filesWithCredentials(dataDir: string): Promise<string[]> {
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  const hits: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const text = (await readFile(join(entry.parentPath, entry.name))).toString('latin1');
    if (credentialFragments(text).length > 0) hits.push(entry.name);
  }
  return hits;
}
