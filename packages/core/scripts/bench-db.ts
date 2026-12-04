// ADR-0002 measurement: migrate a temporary database, insert 10 000 run_events in batched
// transactions and read them back page by page. Prints the timings as JSON.
//
// Run after building (`pnpm typecheck` builds packages/*/dist), from the repo root:
//   node packages/core/scripts/bench-db.ts [--events 10000] [--batch 500] [--page 200]
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { and, asc, eq, gt } from 'drizzle-orm';
import { createDatabase, runMapper, schema } from '@verdict/core';

const { values } = parseArgs({
  options: {
    events: { type: 'string', default: '10000' },
    batch: { type: 'string', default: '500' },
    page: { type: 'string', default: '200' },
  },
});
const totalEvents = Number(values.events);
const batchSize = Number(values.batch);
const pageSize = Number(values.page);

const require = createRequire(import.meta.url);
/** Reads the installed version of `pkg` (walks up from its entry point; exports may hide package.json). */
function versionOf(pkg: string): string {
  let dir = dirname(require.resolve(pkg));
  for (;;) {
    const manifestPath = join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (manifest.name === pkg && manifest.version !== undefined) return manifest.version;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot find the version of ${pkg}`);
    dir = parent;
  }
}

const elapsed = (start: number): number => Math.round((performance.now() - start) * 100) / 100;

const dir = mkdtempSync(join(tmpdir(), 'verdict-bench-'));
try {
  const filePath = join(dir, 'bench.db');

  let start = performance.now();
  const database = createDatabase({ filePath });
  const openAndMigrateMs = elapsed(start);
  const pragmas = database.pragmas();
  const sqliteVersion = (
    database.sqlite.prepare('select sqlite_version() as v').get() as { v: string }
  ).v;

  const runId = 'bench-run';
  database.db
    .insert(schema.runs)
    .values(
      runMapper.toRow({
        id: runId,
        projectId: null,
        target: { kind: 'attach', url: 'http://localhost:3000' },
        origins: ['http://localhost:3000'],
        mode: 'quick',
        status: 'running',
        phase: 'running',
        startedAt: Date.now(),
        finishedAt: null,
        partial: false,
        score: null,
        metrics: null,
      }),
    )
    .run();

  start = performance.now();
  let inserted = 0;
  while (inserted < totalEvents) {
    const count = Math.min(batchSize, totalEvents - inserted);
    const rows = Array.from({ length: count }, (_, i) => ({
      runId,
      ts: Date.now(),
      type: 'log' as const,
      payloadJson: JSON.stringify({
        type: 'log',
        level: 'info',
        message: `event ${String(inserted + i)} ${'x'.repeat(80)}`,
      }),
    }));
    database.transaction((tx) => {
      tx.insert(schema.runEvents).values(rows).run();
    });
    inserted += count;
  }
  const insertMs = elapsed(start);

  start = performance.now();
  let cursor = 0;
  let pages = 0;
  let read = 0;
  for (;;) {
    const page = database.db
      .select()
      .from(schema.runEvents)
      .where(and(eq(schema.runEvents.runId, runId), gt(schema.runEvents.id, cursor)))
      .orderBy(asc(schema.runEvents.id))
      .limit(pageSize)
      .all();
    if (page.length === 0) break;
    pages += 1;
    read += page.length;
    cursor = page[page.length - 1]?.id ?? cursor;
  }
  const paginatedReadMs = elapsed(start);
  database.close();

  if (read !== totalEvents) {
    throw new Error(`read ${String(read)} events, expected ${String(totalEvents)}`);
  }

  const result = {
    platform: `${process.platform}-${process.arch}`,
    versions: {
      node: process.versions.node,
      sqlite: sqliteVersion,
      betterSqlite3: versionOf('better-sqlite3'),
      drizzleOrm: versionOf('drizzle-orm'),
      drizzleKit: versionOf('drizzle-kit'),
    },
    pragmas,
    events: totalEvents,
    batchSize,
    pageSize,
    timingsMs: {
      openAndMigrate: openAndMigrateMs,
      batchedInsert: insertMs,
      paginatedRead: paginatedReadMs,
    },
    pagesRead: pages,
    insertsPerSecond: Math.round(totalEvents / (insertMs / 1000)),
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
