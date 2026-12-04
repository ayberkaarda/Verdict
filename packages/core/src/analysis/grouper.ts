import { createHash } from 'node:crypto';
import type { FailedResult, FailureGroup } from './failure-types.js';

function normaliseErrorMessage(message: string): string {
  return message
    .replace(/(?<![\w\\])'(?:[^'\\\r\n]|\\[^\r\n])*'|(?<!\\)"(?:[^"\\\r\n]|\\[^\r\n])*"|(?<!\\)`(?:[^`\\\r\n]|\\[^\r\n])*`/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:[Zz]|[+-]\d{2}:?\d{2})?)?/g, ' ')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?\b/g, ' ')
    .replace(/(?<![\da-z])[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?![\da-z])/gi, ' ')
    .replace(/(?<![\da-z])(?:0x[\da-f]+|[\da-f]{8,}|(?=[\da-f]{0,6}\d)[\da-f]{6,7})(?![\da-z])/gi, ' ')
    .replace(/(?<=[\w.\]]):\d{1,5}\b/g, '')
    .replace(/[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Groups by SHA-256 key, orders members by result ID and breaks evidence-count ties by result ID. */
export function groupFailures(results: FailedResult[]): FailureGroup[] {
  const groups = new Map<string, { results: FailedResult[]; representative: FailedResult }>();

  for (const result of results) {
    const message = normaliseErrorMessage(result.errorMessage);
    const groupKey = createHash('sha256')
      .update(`${result.failedStepAction ?? ''}${message}${result.urlPath}`)
      .digest('hex');
    const group = groups.get(groupKey);
    if (group === undefined) {
      groups.set(groupKey, { results: [result], representative: result });
      continue;
    }

    group.results.push(result);
    const evidenceDifference = result.evidence.length - group.representative.evidence.length;
    if (evidenceDifference > 0 || (evidenceDifference === 0 && result.resultId < group.representative.resultId)) {
      group.representative = result;
    }
  }

  return [...groups]
    .sort(([left], [right]) => compareIds(left, right))
    .map(([groupKey, group]) => ({
      groupKey,
      results: group.results.sort((left, right) => compareIds(left.resultId, right.resultId)),
      representative: group.representative,
    }));
}
