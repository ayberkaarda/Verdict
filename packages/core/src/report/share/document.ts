import { RunExportSchema, SharedReportSchema, type SharedReport } from '@verdict/shared';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseService } from '../../db/database.js';
import { projects, workspaceTrust } from '../../db/schema.js';
import { exportRun, type RunExportOptions } from '../json-export.js';
import type { Redactor } from '../../security/redactor.js';
import { redactValue } from '../redact.js';
import { createPathMasker } from './path-mask.js';

const PageWithoutScreenshot = RunExportSchema.shape.pages.element.omit({ screenshot: true });

export interface SharedReportOptions extends RunExportOptions {
  /** App data directory, masked literally. */
  readonly dataDir?: string | undefined;
  /** Further local folders masked literally (tests, embedders). */
  readonly pathRoots?: readonly string[];
}

/** Every local folder the engine knows: home, temp, app data and each workspace it has seen. */
function knownRoots(db: DatabaseService, options: SharedReportOptions): string[] {
  const roots = [homedir(), tmpdir(), ...(options.pathRoots ?? [])];
  if (options.dataDir !== undefined) roots.push(options.dataDir);
  if (db.filePath !== ':memory:') roots.push(path.dirname(db.filePath));
  for (const row of db.db.select({ path: projects.path }).from(projects).all()) {
    roots.push(row.path);
  }
  for (const row of db.db
    .select({ path: workspaceTrust.canonicalPath })
    .from(workspaceTrust)
    .all()) {
    roots.push(row.path);
  }
  return roots;
}

export function buildSharedReport(
  db: DatabaseService,
  runId: string,
  options: SharedReportOptions,
): SharedReport | null {
  const exported = exportRun(db, runId, options);
  if (exported === null) return null;
  const { run, pages, specs, results, findings, engineVersion, exportedAt } = exported;
  const document = {
    format: 'verdict.report',
    version: 1,
    sharedAt: exportedAt,
    engineVersion,
    run,
    pages: pages.map((page) => PageWithoutScreenshot.parse(page)),
    specs,
    results,
    findings,
  } satisfies SharedReport;
  // exportRun already applied the secret redactor; this pass masks local paths in every string
  // and keeps the credential-key masking of redactValue.
  const pathMasker: Redactor = {
    redact: createPathMasker(knownRoots(db, options)),
    stream: () => options.redactor.stream(),
  };
  return SharedReportSchema.parse(redactValue(document, pathMasker));
}
