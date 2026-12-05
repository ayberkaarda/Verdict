import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// PHASES Phase 4 acceptance: a scripted MCP client session over stdio against the built CLI
// (`verdict mcp`) starts an attach run on a granted origin, here a tiny local app whose second
// page throws, with real headless Chromium, and reads the failure bundle of the failed result.

const main = fileURLToPath(new URL('../../dist/main.js', import.meta.url));

const HOME = `<!doctype html><html><head><title>Home</title></head><body>
<h1>Home</h1><a href="/broken">Broken page</a></body></html>`;
const BROKEN = `<!doctype html><html><head><title>Broken</title></head><body>
<h1>Broken</h1><script>throw new Error('mcp-fixture-boom');</script></body></html>`;

let app: Server;
let origin: string;
let dataDir: string;

beforeAll(async () => {
  app = createServer((request, response) => {
    const body = request.url === '/broken' ? BROKEN : request.url === '/' ? HOME : undefined;
    if (body === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((app.address() as AddressInfo).port)}`;
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-mcp-stdio-'));
});

afterAll(async () => {
  await new Promise<void>((resolve) =>
    app.close(() => {
      resolve();
    }),
  );
  rmSync(dataDir, { recursive: true, force: true });
});

function environment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.toUpperCase().startsWith('VERDICT_')) env[name] = value;
  }
  return env;
}

describe('verdict mcp over stdio', () => {
  it('starts an attach run on a granted origin and reads its failure bundle', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [main, 'mcp', '--origin', origin, '--data-dir', dataDir, '--no-llm'],
      env: environment(),
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const client = new Client({ name: 'stdio-test', version: '1.0.0' });
    // Anything on stdout that is not a protocol frame surfaces here.
    const protocolErrors: Error[] = [];
    client.onerror = (error) => protocolErrors.push(error);
    await client.connect(transport);
    try {
      const run = await client.callTool(
        { name: 'run_verdict', arguments: { url: `${origin}/` } },
        undefined,
        { timeout: 240_000 },
      );
      const runText = (run.content as { text: string }[])[0]?.text ?? '';
      expect(run.isError, `${runText}\n${stderr}`).not.toBe(true);
      const report = JSON.parse(runText) as {
        runId: string;
        status: string;
        failedResults: { resultId: string; slug: string }[];
      };
      expect(report.status).toBe('completed');
      const failed = report.failedResults[0];
      expect(failed, runText).toBeDefined();

      const bundle = await client.callTool({
        name: 'get_failure_bundle',
        arguments: { resultId: failed?.resultId },
      });
      const bundleText = (bundle.content as { text: string }[])[0]?.text ?? '';
      expect(bundle.isError, bundleText).not.toBe(true);
      const parsed = JSON.parse(bundleText) as {
        runId: string;
        resultId: string;
        result: { status: string; errorMessage: string | null };
      };
      expect(parsed.runId).toBe(report.runId);
      expect(parsed.resultId).toBe(failed?.resultId);
      expect(parsed.result.status).toBe('failed');

      // Not granted: refused, whatever the arguments say.
      const denied = await client.callTool({
        name: 'run_verdict',
        arguments: { url: 'http://127.0.0.1:9/' },
      });
      expect(denied.isError).toBe(true);
      expect(protocolErrors).toEqual([]);
    } finally {
      await client.close();
    }
  }, 300_000);
});
