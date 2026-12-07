import type { RunEvent } from '@verdict/shared';
import type {
  FalsePositive,
  FindingFacts,
  Score,
  SeededBug,
  Signal,
  SignalKind,
  SignalSource,
} from './types.js';

const PATH_PATTERN = /\/[\w\-./]*/;

function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/** The page path a bug is expected to surface on (a broken link surfaces on the link target). */
export function effectivePath(bug: SeededBug): string {
  if (bug.kind !== 'broken_link') return bug.path;
  const target = /\blink to\s+(\/[^\s]*)/i.exec(bug.detail)?.[1];
  return (target ?? bug.path).replace(/[.,;]+$/, '');
}

function apiPath(bug: SeededBug): string | null {
  return /(?:^|\s)(\/api\/[\w\-/]+)/.exec(bug.detail)?.[1] ?? null;
}

/** A security finding's place: the URL path of a header finding, else the source file path. */
function securityPath(target: string): string {
  if (/^https?:\/\//.test(target)) return pathOf(target) ?? target;
  return target.replace(/:\d+(?::\d+)?$/, '');
}

function classify(message: string): SignalKind[] {
  const kinds: SignalKind[] = [];
  if (message.includes('ECONNREFUSED')) kinds.push('connection');
  if (/page error/i.test(message)) kinds.push('page_error');
  if (/server error|\bstatus 5\d\d\b|\b5\d\d\s+https?:/i.test(message)) kinds.push('server_error');
  if (/status 4\d\d/i.test(message)) kinds.push('broken_link');
  if (/\baxe\b|accessib|a11y/i.test(message)) kinds.push('a11y');
  return kinds.length > 0 ? kinds : ['other'];
}

const FINDING_KIND: Readonly<Record<string, SignalKind>> = {
  a11y: 'a11y',
  backend: 'server_error',
  frontend: 'page_error',
  security: 'security',
};

/** Reduces the NDJSON event stream to failure signals attributed to page paths. */
export function extractSignals(events: readonly RunEvent[]): Signal[] {
  const signals: Signal[] = [];
  const testPath = new Map<string, string>();
  for (const event of events) {
    switch (event.type) {
      case 'test_started': {
        const path = PATH_PATTERN.exec(event.title)?.[0];
        if (path !== undefined) testPath.set(event.testId, path);
        break;
      }
      case 'test_finished': {
        const { status, errorMessage } = event.result;
        const path = testPath.get(event.testId);
        if (path === undefined || (status !== 'failed' && status !== 'timeout')) break;
        const text = errorMessage ?? status;
        for (const kind of classify(text)) signals.push({ kind, path, text, source: 'smoke' });
        break;
      }
      case 'page_discovered': {
        const path = pathOf(event.url);
        if (path === null) break;
        if (event.status >= 500) {
          signals.push({
            kind: 'server_error',
            path,
            text: `page status ${String(event.status)}`,
            source: 'smoke',
          });
        } else if (event.status >= 400) {
          signals.push({
            kind: 'broken_link',
            path,
            text: `page status ${String(event.status)}`,
            source: 'smoke',
          });
        }
        break;
      }
      case 'finding': {
        const { finding } = event;
        const facts: FindingFacts = {
          source: finding.source,
          ruleId: finding.ruleId,
          title: finding.title,
          patchStatus: finding.patchStatus,
          confidence: finding.confidence,
          files: finding.files,
          observationTexts: finding.observations.map((observation) => observation.text),
          critic: finding.critic,
        };
        const everything = [finding.title, ...facts.observationTexts].join('\n');
        const kind: SignalKind =
          /econnrefused/i.test(finding.ruleId ?? '') || everything.includes('ECONNREFUSED')
            ? 'connection'
            : (FINDING_KIND[finding.category] ?? 'other');
        const fromTarget =
          finding.target === null
            ? null
            : kind === 'security'
              ? securityPath(finding.target)
              : pathOf(finding.target);
        const path = fromTarget ?? PATH_PATTERN.exec(finding.title)?.[0] ?? null;
        if (path !== null) {
          const source: SignalSource = ['runner', 'catalog', 'llm'].includes(finding.source)
            ? (finding.source as SignalSource)
            : 'other';
          signals.push({ kind, path, text: finding.title, source, finding: facts });
        }
        break;
      }
      default:
        break;
    }
  }
  return signals;
}

function matches(bug: SeededBug, signal: Signal): boolean {
  if (bug.kind === 'security') {
    return (
      signal.kind === 'security' &&
      signal.path === bug.path &&
      signal.finding?.ruleId === bug.ruleId
    );
  }
  if (signal.kind !== bug.kind || signal.path !== effectivePath(bug)) return false;
  if (bug.kind !== 'server_error') return true;
  // When the signal names API URLs, the bug's own API route has to be among them.
  const api = apiPath(bug);
  const listed = /\/api\/[\w\-/]+/.test(signal.text);
  return api === null || !listed || signal.text.includes(api);
}

/** The signals that evidence one bug (same rules as detection). */
export function signalsFor(bug: SeededBug, signals: readonly Signal[]): Signal[] {
  return signals.filter((signal) => matches(bug, signal));
}

/** Scores the default run: scenario-only manifest entries are not part of it. */
export function scoreSignals(allBugs: readonly SeededBug[], signals: readonly Signal[]): Score {
  // The OpenAPI smoke runs in the default run too, so its seeded mismatch is expected there even
  // though the manifest lists it under a scenario.
  const mismatches = allBugs.filter((bug) => bug.kind === 'schema_mismatch');
  const bugs = allBugs.filter((bug) => bug.scenario === undefined);
  const detected: string[] = [];
  const missed: string[] = [];
  for (const bug of bugs) {
    (signals.some((signal) => matches(bug, signal)) ? detected : missed).push(bug.id);
  }
  const seen = new Set<string>();
  const falsePositives: FalsePositive[] = [];
  for (const signal of signals) {
    // Security findings are judged by the scanner scenarios, never as page failures.
    if (signal.kind === 'security') continue;
    const key = `${signal.kind}:${signal.path}`;
    if (seen.has(key)) continue;
    const expected =
      bugs.some((bug) =>
        signal.kind === 'other'
          ? bug.path === signal.path || effectivePath(bug) === signal.path
          : bug.kind === signal.kind && effectivePath(bug) === signal.path,
      ) ||
      (signal.kind === 'other' && mismatches.some((bug) => bug.path === signal.path));
    if (expected) continue;
    seen.add(key);
    falsePositives.push(signal);
  }
  return { seeded: bugs.length, detected, missed, falsePositives };
}
