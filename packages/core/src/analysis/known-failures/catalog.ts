import type { Observation } from '@verdict/shared';
import type { EvidenceItem, FailureGroup } from '../failure-types.js';
import { frameworkFailureNotes, knownFailureRules, type KnownFailureRule } from './rules.js';

export interface CatalogMatch {
  readonly ruleId: string;
  readonly category: KnownFailureRule['category'];
  readonly severity: KnownFailureRule['severity'];
  readonly title: string;
  readonly rootCause: string;
  readonly recommendation: string;
  readonly observations: Observation[];
}

function ruleSource(kind: EvidenceItem['kind']): KnownFailureRule['source'] | undefined {
  switch (kind) {
    case 'console':
    case 'page_error':
    case 'stderr':
      return kind;
    case 'http_response':
    case 'transport_failure':
      return 'network';
    default:
      return undefined;
  }
}

function evidenceText(item: EvidenceItem): string {
  if (item.kind === 'http_response' && item.status !== undefined && item.url !== undefined) {
    const url = URL.parse(item.url, 'http://verdict.invalid');
    if (url !== null) return `HTTP ${String(item.status)} ${url.pathname}`;
  }
  return item.text;
}

function findMatch(
  pattern: string | RegExp,
  text: string,
): { index: number; captures: readonly string[] } | null {
  if (typeof pattern === 'string') {
    const index = text.indexOf(pattern);
    return index < 0 ? null : { index, captures: [] };
  }
  const match = pattern.exec(text);
  return match === null ? null : { index: match.index, captures: match };
}

function observationText(text: string, matchIndex: number): string {
  if (text.length <= 300) return text;
  const start = Math.max(0, matchIndex - 60);
  return `${start === 0 ? '' : '...'}${text.slice(start, start + 294)}${start + 294 < text.length ? '...' : ''}`;
}

function normaliseTag(tag: string): string {
  return tag.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export class KnownFailureCatalog {
  /** Uses rule order to select the diagnosis and the first matching item to fill its template. */
  diagnose(group: FailureGroup): CatalogMatch | null {
    const evidence = group.representative.evidence.map((item) => ({
      id: item.id,
      source: ruleSource(item.kind),
      text: evidenceText(item),
    }));

    let diagnosis: CatalogMatch | null = null;
    const citedIds = new Set<string>();
    for (const rule of knownFailureRules) {
      if (diagnosis !== null && diagnosis.ruleId !== rule.id) continue;
      for (const item of evidence) {
        if (item.source !== rule.source || citedIds.has(item.id)) continue;
        const match = findMatch(rule.match, item.text);
        if (match === null) continue;
        diagnosis ??= {
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          title: rule.title,
          rootCause: rule.rootCause.replace(
            /\$(\d+)/g,
            (_, slot: string) => match.captures[Number(slot)] ?? '',
          ),
          recommendation: rule.recommendation,
          observations: [],
        };
        diagnosis.observations.push({
          text: observationText(item.text, match.index),
          evidenceIds: [item.id],
        });
        citedIds.add(item.id);
        if (diagnosis.observations.length === 8) return diagnosis;
      }
    }
    return diagnosis;
  }

  frameworkNotes(tags: readonly string[], stack: readonly string[]): string[] {
    const errorTags = new Set(tags.map(normaliseTag));
    const stackTags = new Set(stack.map(normaliseTag));
    return frameworkFailureNotes
      .filter(
        (note) => note.tags.some((tag) => errorTags.has(normaliseTag(tag)))
          && note.stack.some((framework) => stackTags.has(normaliseTag(framework))),
      )
      .map((note) => note.text);
  }
}
