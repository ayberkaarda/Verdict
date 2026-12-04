import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { EvidenceItem, FailedResult } from '../../src/analysis/failure-types.js';
import { groupFailures } from '../../src/analysis/grouper.js';

function failure(resultId: string, overrides: Partial<FailedResult> = {}): FailedResult {
  return {
    resultId,
    specId: `spec-${resultId}`,
    specTitle: 'Opens inventory',
    failedStepIndex: 1,
    failedStepAction: 'click',
    errorMessage: 'Request failed',
    urlPath: '/inventory',
    evidence: [],
    stepStartedAt: null,
    stepEndedAt: null,
    ...overrides,
  };
}

function evidence(...ids: string[]): EvidenceItem[] {
  return ids.map((id) => ({ id, kind: 'console', text: 'Request failed' }));
}

describe('groupFailures', () => {
  it('groups equivalent errors with different IDs, quoted values, ports, timestamps and whitespace', () => {
    const first = failure('a', {
      errorMessage: '2026-11-30T08:09:10.731Z  connect ECONNREFUSED localhost:3000\tfor request 42'
        + ' trace deadbeef code 0x2e value "alpha" key `foo` token \'can\\\'t\''
        + ' UUID 550e8400-e29b-41d4-a716-446655440000',
    });
    const second = failure('b', {
      errorMessage: '2026-12-01 13:01:49+03:00\nconnect ECONNREFUSED localhost:48321 for request 98126'
        + ' trace a3f411 code 0xdead00 value "different value" key `bar` token \'other\''
        + ' UUID b212867e-9bd7-40fe-87eb-427871db5584',
    });

    const groups = groupFailures([second, first]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.results).toEqual([first, second]);
  });

  it('hashes the action, normalised message and path, and keeps each distinct input separate', () => {
    const original = failure('a', { errorMessage: 'Request   failed 410' });
    const groups = groupFailures([
      original,
      failure('b', { failedStepAction: 'goto' }),
      failure('c', { errorMessage: 'Request timed out' }),
      failure('d', { urlPath: '/inventory/201' }),
      failure('e', { urlPath: '/inventory/204' }),
      failure('f', { failedStepAction: null, failedStepIndex: null }),
    ]);

    expect(groups).toHaveLength(6);
    expect(groups.find((group) => group.representative === original)?.groupKey).toBe(
      createHash('sha256').update('clickRequest failed/inventory').digest('hex'),
    );
    expect(groups.map((group) => group.groupKey)).toEqual(groups.map((group) => group.groupKey).sort());
    expect(groupFailures([])).toEqual([]);
  });

  it('selects the most evidence and breaks ties by result ID regardless of input order', () => {
    const least = failure('a', { evidence: evidence('console#1') });
    const most = failure('b', { evidence: evidence('console#1', 'console#2') });
    const tied = failure('c', { evidence: evidence('console#1', 'console#2') });
    const anotherGroup = failure('d', { urlPath: '/other' });
    const inputs = [tied, anotherGroup, least, most];

    const groups = groupFailures(inputs);
    expect(groups).toEqual(groupFailures([...inputs].reverse()));
    expect(groups.find((group) => group.results.length === 3)).toMatchObject({
      results: [least, most, tied],
      representative: most,
    });
    expect(inputs).toEqual([tied, anotherGroup, least, most]);
  });
});
