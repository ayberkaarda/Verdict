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

function response(id: string, url: string, status = 500): EvidenceItem {
  return { id, kind: 'http_response', url, status, text: `GET ${url} -> ${String(status)}` };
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
    const original = failure('a', {
      errorMessage: 'Request   failed 410',
      evidence: [response('net#1', '/api/inventory', 410)],
    });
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

  it('splits two failing endpoints and limits the representative HTTP evidence to each endpoint', () => {
    const report = response('net#1', 'https://app.test/api/report');
    const stats = response('net#2', 'https://app.test/api/stats');
    const missing = response('net#3', 'https://app.test/favicon.ico', 404);
    const reportRetry = response('net#4', 'https://app.test/api/report?retry=1');
    const shared = evidence('console#1');
    const result = failure('a', {
      failedStepAction: 'expect_no_server_errors',
      evidence: [report, ...shared, stats, missing, reportRetry],
    });

    const groups = groupFailures([result]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.representative.evidence)).toEqual(expect.arrayContaining([
      [report, ...shared, reportRetry],
      [...shared, stats],
    ]));
    for (const group of groups) expect(group.results[0]).toBe(result);
    expect(result.evidence).toEqual([report, ...shared, stats, missing, reportRetry]);
  });

  it('groups the same endpoint across pages and normalises path IDs and numbers', () => {
    const firstUrl = 'https://app.test/api/accounts/42/reports/550e8400-e29b-41d4-a716-446655440000?view=all';
    const secondUrl = '/api/accounts/73/reports/b212867e-9bd7-40fe-87eb-427871db5584/';
    const first = failure('a', {
      urlPath: '/overview',
      evidence: [response('net#1', firstUrl)],
    });
    const second = failure('b', {
      urlPath: '/details',
      failedStepAction: 'expect_no_server_errors',
      errorMessage: `1 server error: 503 ${secondUrl}`,
      evidence: [response('net#1', secondUrl, 503)],
    });

    const groups = groupFailures([second, first]);
    expect(groups).toEqual(groupFailures([first, second]));
    expect(groups).toHaveLength(1);
    expect(groups[0]?.results).toEqual([first, second]);
    expect(groups[0]?.representative).toEqual(first);
  });

  it('distinguishes methods on the same path and reads status from server-error step evidence', () => {
    const get = response('net#1', '/api/report');
    const post: EvidenceItem = { id: 'net#2', kind: 'http_response', text: 'POST /api/report -> 500' };
    const result = failure('a', { failedStepAction: 'expect_no_server_errors', evidence: [get, post] });

    const groups = groupFailures([result]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.representative.evidence)).toEqual(expect.arrayContaining([
      [get],
      [post],
    ]));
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
