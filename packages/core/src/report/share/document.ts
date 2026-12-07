import { RunExportSchema, SharedReportSchema, type SharedReport } from '@verdict/shared';
import type { DatabaseService } from '../../db/database.js';
import { exportRun, type RunExportOptions } from '../json-export.js';
import type { Redactor } from '../../security/redactor.js';
import { redactValue } from '../redact.js';

const PATH_MASK = '[REDACTED:path]';
const PageWithoutScreenshot = RunExportSchema.shape.pages.element.omit({ screenshot: true });
// File URLs, drive/UNC paths and slash-rooted paths can appear in error and finding text.
const PATH_START = String.raw`(?:file:(?:[/\\]|[a-z]:)|[a-z]:[/\\]|[/\\]{2}|/)`;
const QUOTED_PATH = new RegExp(String.raw`(["'\x60])${PATH_START}(?:(?!\1)[^\r\n])+\1`, 'gi');
// Match web URLs before bare paths so an ordinary URL's slash separators are preserved.
const URL_OR_PATH = new RegExp(
  String.raw`https?://[^\s"'<>\x60]+|(?<![\p{L}\p{N}_.</\\-])${PATH_START}(?:\\ |[^\s"'<>\x60(){}\x5b\x5d,;])+`,
  'giu',
);

function maskPaths(text: string): string {
  return text
    .replace(QUOTED_PATH, (_match: string, quote: string) => `${quote}${PATH_MASK}${quote}`)
    .replace(URL_OR_PATH, (token) => {
      if (!/^https?:\/\//i.test(token)) return PATH_MASK;
      // Dev servers may expose their local paths under /@fs/.
      return token
        .replace(/^(https?:\/\/)[^/?#]*@/i, '$1')
        .replace(/\/@fs\/[^?#]*/i, `/${PATH_MASK}`)
        .replace(
          /([?&#][^?&#=]+?=)(?:(?:file|[a-z])(?::|%3a))?(?:[/\\]|%2f|%5c)[^&#]*/gi,
          `$1${PATH_MASK}`,
        );
    });
}

export function buildSharedReport(
  db: DatabaseService,
  runId: string,
  options: RunExportOptions,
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
  const pathMasker: Redactor = { redact: maskPaths, stream: () => options.redactor.stream() };
  return SharedReportSchema.parse(redactValue(document, pathMasker));
}
