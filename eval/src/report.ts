import { signalsFor } from './score.js';
import type {
  BugReport,
  FindingFacts,
  FindingShare,
  SeededBug,
  Signal,
  SignalSource,
} from './types.js';

const LOCATION_PATTERN = /([\w@./\\-]+\.(?:tsx?|jsx?|mjs|cjs)):(\d+)(?::\d+)?/g;

/** `file:line` positions named by a finding's observations and files. */
export function locationsOf(finding: FindingFacts): string[] {
  const out: string[] = [];
  for (const text of [...finding.observationTexts, ...finding.files]) {
    for (const match of text.matchAll(LOCATION_PATTERN)) {
      const [, file, line] = match;
      if (file !== undefined && line !== undefined)
        out.push(`${file.replaceAll('\\', '/')}:${line}`);
    }
  }
  return out;
}

const SOURCE_RANK: readonly SignalSource[] = ['smoke', 'runner', 'catalog', 'llm', 'other'];

function criticSummary(critic: unknown): string | null {
  if (typeof critic !== 'object' || critic === null) return null;
  const record = critic as Record<string, unknown>;
  const confidence = record['confidence'];
  const patch = record['patch'];
  const parts: string[] = [];
  if (typeof confidence === 'object' && confidence !== null) {
    const { original, final } = confidence as Record<string, unknown>;
    if (typeof original === 'number' && typeof final === 'number') {
      parts.push(`conf ${original.toFixed(2)}->${final.toFixed(2)}`);
    }
  }
  if (typeof patch === 'object' && patch !== null) {
    const files = (patch as Record<string, unknown>)['files'];
    if (Array.isArray(files)) parts.push(`patch files ${String(files.length)}`);
  }
  return parts.length === 0 ? null : parts.join(', ');
}

/** The eval v1 report of one bug: detection, sources, critic, patch and location accuracy. */
export function reportBug(bug: SeededBug, signals: readonly Signal[]): BugReport {
  const matched = signalsFor(bug, signals);
  const sources = SOURCE_RANK.filter((source) =>
    matched.some((signal) => signal.source === source),
  );
  const findings = matched.flatMap((signal) =>
    signal.finding === undefined ? [] : [signal.finding],
  );
  const withPatch = findings.find((finding) => finding.patchStatus !== 'none');
  const best = withPatch ?? findings[0];
  let location: BugReport['location'] = null;
  if (bug.location !== undefined) {
    const found = findings.flatMap(locationsOf);
    const expected = bug.location;
    location =
      expected === null
        ? { expected: 'unknown', found, ok: found.length === 0 }
        : {
            expected: `${expected.file}:${String(expected.line)}`,
            found,
            ok: found.some((entry) => entry.endsWith(`${expected.file}:${String(expected.line)}`)),
          };
  }
  return {
    id: bug.id,
    kind: bug.kind,
    detected: matched.length > 0,
    sources,
    patchStatus: best?.patchStatus ?? null,
    critic: best === undefined ? null : criticSummary(best.critic),
    location,
  };
}

/** Catalog vs LLM share over every finding of the run. */
export function findingShare(signals: readonly Signal[]): FindingShare {
  const bySource: Record<string, number> = {};
  for (const signal of signals) {
    if (signal.finding === undefined) continue;
    bySource[signal.finding.source] = (bySource[signal.finding.source] ?? 0) + 1;
  }
  const catalog = bySource['catalog'] ?? 0;
  const llm = bySource['llm'] ?? 0;
  return {
    total: Object.values(bySource).reduce((sum, count) => sum + count, 0),
    bySource,
    catalogShare: catalog + llm === 0 ? null : catalog / (catalog + llm),
  };
}
