// `pnpm probe:providers`: a manual diagnostic of the local LLM servers configured in the
// environment (see ../README.md). Prints one row per server and writes the full results to
// results/<YYYY-MM-DD>.json. Exits 0 whenever it ran; only a crash of the script itself fails.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeServer, REQUEST_TIMEOUT_MS, SERVERS, type ProbeRow } from './probe.js';

const resultsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'results');

function localDate(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function flag(value: boolean | null): string {
  return value === null ? '-' : value ? 'yes' : 'no';
}

function cells(row: ProbeRow): string[] {
  if (row.status === 'not configured') return [row.server, row.status, '-', '-', '-', '-', '-', ''];
  const versions =
    row.versions === null
      ? '-'
      : Object.entries(row.versions)
          .map(([key, value]) => `${key}=${value}`)
          .join(' ');
  return [
    row.server,
    row.status,
    row.model ?? '-',
    flag(row.jsonSchemaAccepted),
    `${flag(row.outputValidates.plan)}/${flag(row.outputValidates.generate)}`,
    flag(row.usageReportedInStream),
    versions,
    row.errors[0] ?? '',
  ];
}

function table(rows: readonly ProbeRow[]): string {
  const header = [
    'server',
    'status',
    'model',
    'json_schema',
    'valid plan/gen',
    'usage',
    'versions',
    'error',
  ];
  const body = rows.map(cells);
  const widths = header.map((title, i) =>
    Math.max(title.length, ...body.map((line) => (line[i] ?? '').length)),
  );
  const format = (line: readonly string[]): string =>
    line
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd();
  return [format(header), ...body.map(format)].join('\n');
}

async function main(): Promise<void> {
  const startedAt = new Date();
  const rows: ProbeRow[] = [];
  for (const server of SERVERS) {
    if (process.env[server.urlEnv] !== undefined) {
      process.stdout.write(`probing ${server.name}...\n`);
    }
    rows.push(await probeServer(server, process.env));
  }
  const file = join(resultsDir, `${localDate(startedAt)}.json`);
  await mkdir(resultsDir, { recursive: true });
  const report = {
    generatedAt: startedAt.toISOString(),
    node: process.version,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    results: rows,
  };
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${table(rows)}\n\nresults: ${relative(process.cwd(), file)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `probe:providers crashed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
