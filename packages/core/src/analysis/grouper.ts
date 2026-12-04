import { createHash } from 'node:crypto';
import type { EvidenceItem, FailedResult, FailureGroup } from './failure-types.js';
import { normalisePath } from './stack/stderr.js';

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

// HTTP evidence starts with `METHOD <url> -> STATUS`.
const REQUEST = /^([a-z][a-z0-9-]*)[ \t]+((?:https?:\/\/|\/)\S*)(?:[ \t]+->[ \t]+(\d{3})\b)?/i;
const PATH_ID = /(?<=\/)(?:\d+|0x[\da-f]+|[\da-f]{8,}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?=\/|$)/gi;

function groupEntries(result: FailedResult): [key: string, representative: FailedResult][] {
  const responseEndpoints = new Map<EvidenceItem, string>();
  const failingEndpoints = new Set<string>();

  for (const item of result.evidence) {
    if (item.kind !== 'http_response') continue;
    const request = REQUEST.exec(item.text);
    const url = item.url ?? request?.[2];
    if (url === undefined) continue;
    const path = URL.canParse(url) ? new URL(url).pathname : url;
    if (!path.startsWith('/')) continue;

    const method = request?.[1]?.toUpperCase() ?? '';
    const endpoint = `${method} ${normalisePath(path).replace(PATH_ID, ':id')}`;
    responseEndpoints.set(item, endpoint);
    const status = item.status ?? (
      result.failedStepAction === 'expect_no_server_errors' ? Number(request?.[3] ?? 0) : 0
    );
    if (status >= 500) failingEndpoints.add(endpoint);
  }

  if (failingEndpoints.size === 0) {
    const message = normaliseErrorMessage(result.errorMessage);
    return [[`${result.failedStepAction ?? ''}${message}${result.urlPath}`, result]];
  }

  return [...failingEndpoints].map((endpoint) => [
    JSON.stringify(['server_error', endpoint]),
    {
      ...result,
      evidence: result.evidence.filter(
        (item) => item.kind !== 'http_response' || responseEndpoints.get(item) === endpoint,
      ),
    },
  ]);
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Groups server errors by endpoint and orders members and evidence-count ties by result ID. */
export function groupFailures(results: FailedResult[]): FailureGroup[] {
  const groups = new Map<string, { results: FailedResult[]; representative: FailedResult }>();

  for (const result of results) {
    for (const [key, representative] of groupEntries(result)) {
      const groupKey = createHash('sha256').update(key).digest('hex');
      const group = groups.get(groupKey);
      if (group === undefined) {
        groups.set(groupKey, { results: [result], representative });
        continue;
      }

      group.results.push(result);
      const evidenceDifference = representative.evidence.length - group.representative.evidence.length;
      if (evidenceDifference > 0 || (evidenceDifference === 0 && result.resultId < group.representative.resultId)) {
        group.representative = representative;
      }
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
