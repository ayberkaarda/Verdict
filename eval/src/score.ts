import type { RunEvent } from '@verdict/shared';
import type { FalsePositive, Score, SeededBug, Signal } from './types.js';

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

function classify(message: string): Signal['kind'][] {
  const kinds: Signal['kind'][] = [];
  if (/page error/i.test(message)) kinds.push('page_error');
  if (/server error|\bstatus 5\d\d\b|\b5\d\d\s+https?:/i.test(message)) kinds.push('server_error');
  if (/status 4\d\d/i.test(message)) kinds.push('broken_link');
  if (/\baxe\b|accessib|a11y/i.test(message)) kinds.push('a11y');
  return kinds.length > 0 ? kinds : ['other'];
}

const FINDING_KIND: Readonly<Record<string, Signal['kind']>> = {
  a11y: 'a11y',
  backend: 'server_error',
  frontend: 'page_error',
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
        for (const kind of classify(text)) signals.push({ kind, path, text });
        break;
      }
      case 'page_discovered': {
        const path = pathOf(event.url);
        if (path === null) break;
        if (event.status >= 500) {
          signals.push({ kind: 'server_error', path, text: `page status ${String(event.status)}` });
        } else if (event.status >= 400) {
          signals.push({ kind: 'broken_link', path, text: `page status ${String(event.status)}` });
        }
        break;
      }
      case 'finding': {
        const { finding } = event;
        const kind = FINDING_KIND[finding.category] ?? 'other';
        const fromTarget = finding.target === null ? null : pathOf(finding.target);
        const path = fromTarget ?? PATH_PATTERN.exec(finding.title)?.[0] ?? null;
        if (path !== null) signals.push({ kind, path, text: finding.title });
        break;
      }
      default:
        break;
    }
  }
  return signals;
}

function matches(bug: SeededBug, signal: Signal): boolean {
  if (signal.kind !== bug.kind || signal.path !== effectivePath(bug)) return false;
  if (bug.kind !== 'server_error') return true;
  // When the signal names API URLs, the bug's own API route has to be among them.
  const api = apiPath(bug);
  const listed = /\/api\/[\w\-/]+/.test(signal.text);
  return api === null || !listed || signal.text.includes(api);
}

export function scoreSignals(bugs: readonly SeededBug[], signals: readonly Signal[]): Score {
  const detected: string[] = [];
  const missed: string[] = [];
  for (const bug of bugs) {
    (signals.some((signal) => matches(bug, signal)) ? detected : missed).push(bug.id);
  }
  const seen = new Set<string>();
  const falsePositives: FalsePositive[] = [];
  for (const signal of signals) {
    const key = `${signal.kind}:${signal.path}`;
    if (seen.has(key)) continue;
    const expected = bugs.some((bug) =>
      signal.kind === 'other'
        ? bug.path === signal.path || effectivePath(bug) === signal.path
        : bug.kind === signal.kind && effectivePath(bug) === signal.path,
    );
    if (expected) continue;
    seen.add(key);
    falsePositives.push(signal);
  }
  return { seeded: bugs.length, detected, missed, falsePositives };
}
