import { describe, expect, it } from 'vitest';
import type { EvidenceItem, FailedResult, FailureGroup } from '../../../src/analysis/failure-types.js';
import { KnownFailureCatalog } from '../../../src/analysis/known-failures/index.js';

function result(evidence: EvidenceItem[]): FailedResult {
  return {
    resultId: 'result-1',
    specId: 'spec-1',
    specTitle: 'Opens inventory',
    failedStepIndex: 0,
    failedStepAction: 'goto',
    errorMessage: 'Request failed',
    urlPath: '/inventory',
    evidence,
    stepStartedAt: null,
    stepEndedAt: null,
  };
}

function group(...evidence: EvidenceItem[]): FailureGroup {
  const representative = result(evidence);
  return { groupKey: 'group-1', results: [representative], representative };
}

interface RuleExample {
  ruleId: string;
  kind: EvidenceItem['kind'];
  positive: string;
  nearMiss: string;
}

const examples: RuleExample[] = [
  {
    ruleId: 'econnrefused-backend',
    kind: 'stderr',
    positive: 'Error: connect ECONNREFUSED 127.0.0.1:3000',
    nearMiss: 'Error: connect ETIMEDOUT 127.0.0.1:3000',
  },
  {
    ruleId: 'econnrefused-backend',
    kind: 'page_error',
    positive: 'TypeError: fetch failed',
    nearMiss: 'TypeError: prefetch failed',
  },
  {
    ruleId: 'econnrefused-backend',
    kind: 'transport_failure',
    positive: 'net::ERR_CONNECTION_REFUSED',
    nearMiss: 'net::ERR_ABORTED',
  },
  {
    ruleId: 'port-in-use',
    kind: 'stderr',
    positive: 'Error: listen EADDRINUSE: address already in use :::3000',
    nearMiss: 'Error: listen EADDRNOTAVAIL: address not available',
  },
  {
    ruleId: 'hydration-mismatch',
    kind: 'console',
    positive: 'Warning: Text content did not match. Server: "old" Client: "new"',
    nearMiss: 'Hydration completed successfully',
  },
  {
    ruleId: 'hydration-mismatch',
    kind: 'page_error',
    positive: 'Hydration failed because the server rendered HTML did not match the client.',
    nearMiss: 'Hydration started while rendering',
  },
  {
    ruleId: 'cors-rejection',
    kind: 'console',
    positive: 'Access to fetch has been blocked by CORS policy',
    nearMiss: 'CORS policy is enabled',
  },
  {
    ruleId: 'missing-environment-variable',
    kind: 'stderr',
    positive: 'Error: Missing required environment variable: "API_KEY"',
    nearMiss: 'Error: Unused environment variable: "API_KEY"',
  },
  {
    ruleId: 'missing-environment-variable',
    kind: 'stderr',
    positive: 'Prisma error: Environment variable not found: DATABASE_URL',
    nearMiss: 'Environment variable found: DATABASE_URL',
  },
  {
    ruleId: 'missing-environment-variable',
    kind: 'page_error',
    positive: 'process.env.API_KEY is undefined',
    nearMiss: 'process.env.API_KEY is defined',
  },
  {
    ruleId: 'missing-environment-variable',
    kind: 'console',
    positive: "Invalid environment variables: { DATABASE_URL: [ 'Required' ] }",
    nearMiss: "Invalid environment variables: { DATABASE_URL: [ 'Invalid URL' ] }",
  },
  {
    ruleId: 'chunk-load-failed',
    kind: 'page_error',
    positive: 'ChunkLoadError: Loading chunk 42 failed',
    nearMiss: 'Loading chunk 42 succeeded',
  },
  {
    ruleId: 'chunk-load-failed',
    kind: 'console',
    positive: 'Loading chunk 128 failed.',
    nearMiss: 'Loading chunk 128 failedOver',
  },
  {
    ruleId: 'chunk-load-failed',
    kind: 'page_error',
    positive: 'TypeError: Failed to fetch dynamically imported module',
    nearMiss: 'Successfully fetched dynamically imported module',
  },
  {
    ruleId: 'database-connection-failed',
    kind: 'stderr',
    positive: 'psql: error: connection to server failed: Connection refused',
    nearMiss: 'psql: connected to database',
  },
  {
    ruleId: 'database-connection-failed',
    kind: 'stderr',
    positive: "Can't connect to local MySQL server through socket",
    nearMiss: 'MySQL server connection established',
  },
  {
    ruleId: 'database-connection-failed',
    kind: 'stderr',
    positive: 'Error: SQLITE_CANTOPEN: unable to open database file',
    nearMiss: 'Error: SQLITE_BUSY: database is locked',
  },
  {
    ruleId: 'database-connection-failed',
    kind: 'stderr',
    positive: 'MongoServerSelectionError: server selection timed out',
    nearMiss: 'Mongo server selection completed',
  },
  {
    ruleId: 'unhandled-server-rejection',
    kind: 'stderr',
    positive: 'UnhandledPromiseRejectionWarning: Error: the operation failed',
    nearMiss: 'Handled promise rejection: Error: the operation failed',
  },
  {
    ruleId: 'mixed-content',
    kind: 'console',
    positive: 'Mixed Content: The page at https://app.test requested an insecure resource.',
    nearMiss: 'Mixed Content: The request was automatically upgraded to HTTPS.',
  },
  {
    ruleId: 'mixed-content',
    kind: 'transport_failure',
    positive: 'net::ERR_MIXED_CONTENT',
    nearMiss: 'net::ERR_BLOCKED_BY_CLIENT',
  },
];

const catalog = new KnownFailureCatalog();

describe('KnownFailureCatalog.diagnose', () => {
  it.each(examples)('recognises $ruleId in $positive and ignores $nearMiss', ({ ruleId, kind, positive, nearMiss }) => {
    const item: EvidenceItem = { id: 'matched#1', kind, text: positive };
    expect(catalog.diagnose(group(item))).toMatchObject({
      ruleId,
      observations: [{ text: positive, evidenceIds: [item.id] }],
    });
    expect(catalog.diagnose(group({ ...item, text: nearMiss }))).toBeNull();
  });

  it.each([401, 403])('diagnoses an HTTP %i response on an API used by the page', (status) => {
    const item: EvidenceItem = {
      id: 'net#1', kind: 'http_response', status, url: 'https://app.test/api/items?view=all', text: '',
    };
    expect(catalog.diagnose(group(item))).toMatchObject({
      ruleId: 'api-auth-rejected',
      category: 'auth',
      rootCause: `An API request used by the page returned HTTP ${String(status)}.`,
      observations: [{ text: `HTTP ${String(status)} /api/items`, evidenceIds: [item.id] }],
    });
    expect(catalog.diagnose(group({ ...item, url: 'https://app.test/docs/api-guide' }))).toBeNull();
    expect(catalog.diagnose(group({ ...item, status: 404 }))).toBeNull();
    expect(catalog.diagnose(group({ ...item, kind: 'transport_failure' }))).toBeNull();
  });

  it('recognises script and stylesheet 404s while ignoring page 404s and successful asset responses', () => {
    const item: EvidenceItem = {
      id: 'net#1', kind: 'http_response', status: 404, url: '/_next/static/chunks/page.js?v=2', text: '',
    };
    expect(catalog.diagnose(group(item))?.ruleId).toBe('chunk-load-failed');
    expect(catalog.diagnose(group({ ...item, url: '/assets/index-7fbbf.css' }))?.ruleId).toBe('chunk-load-failed');
    expect(catalog.diagnose(group({ ...item, url: '/docs/missing?asset=index.js' }))).toBeNull();
    expect(catalog.diagnose(group({ ...item, status: 200 }))).toBeNull();
  });

  it('uses captures from the matching item in the root cause', () => {
    const input = group({ id: 'stderr#1', kind: 'stderr', text: 'Missing environment variable: API_SECRET' });
    expect(catalog.diagnose(input)?.rootCause).toContain('API_SECRET');
  });

  it('uses authored priority and cites the matching evidence across sources', () => {
    const input = group(
      { id: 'page#1', kind: 'page_error', text: 'TypeError: Failed to fetch' },
      { id: 'net#1', kind: 'transport_failure', text: 'Cross-Origin Request Blocked' },
      { id: 'console#1', kind: 'console', text: 'Request blocked by CORS policy' },
    );
    const match = catalog.diagnose(input);
    expect(match?.ruleId).toBe('cors-rejection');
    const citedIds = match?.observations.flatMap((observation) => observation.evidenceIds);
    expect(citedIds).toEqual(['console#1', 'net#1']);
    expect(input.representative.evidence.map((item) => item.id)).toEqual(expect.arrayContaining(citedIds ?? []));

    expect(catalog.diagnose(group(
      { id: 'net#1', kind: 'transport_failure', text: 'net::ERR_CONNECTION_REFUSED' },
      { id: 'stderr#1', kind: 'stderr', text: 'MongoServerSelectionError: connect ECONNREFUSED' },
    ))?.ruleId).toBe('database-connection-failed');
  });

  it('diagnoses only the representative evidence and respects each rule source', () => {
    const input = group(
      { id: 'page#1', kind: 'page_error', text: 'UnhandledPromiseRejectionWarning: rejected' },
      { id: 'step#1', kind: 'step', text: 'connect ECONNREFUSED 127.0.0.1:9000' },
    );
    const other = {
      ...result([{ id: 'stderr#1', kind: 'stderr', text: 'EADDRINUSE' }]),
      resultId: 'result-2',
    };
    expect(catalog.diagnose({ ...input, results: [...input.results, other] })).toBeNull();
    expect(catalog.diagnose(group())).toBeNull();
  });

  it('keeps an observation short and includes a match deep in a log', () => {
    const text = `${'noise '.repeat(200)}listen EADDRINUSE: address already in use`;
    const observation = catalog.diagnose(group({ id: 'stderr#1', kind: 'stderr', text }))?.observations[0];
    expect(observation?.text).toContain('EADDRINUSE');
    expect(observation?.text.length).toBeLessThanOrEqual(300);
  });
});

describe('KnownFailureCatalog.frameworkNotes', () => {
  it('retrieves notes in stable order from overlapping error and framework tags', () => {
    const notes = catalog.frameworkNotes(['ENV', 'hydration', 'Env'], ['Next.js', 'react', 'nextjs']);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('React hydration');
    expect(notes[1]).toContain('NEXT_PUBLIC_');
    expect(catalog.frameworkNotes(['hydration', 'env'], ['react', 'Next.js'])).toEqual(notes);
    expect(catalog.frameworkNotes(['missing-environment-variable'], ['Vite'])).toEqual([
      expect.stringContaining('import.meta.env'),
    ]);
    expect(catalog.frameworkNotes(['hydration'], ['express'])).toEqual([]);
    expect(catalog.frameworkNotes(['prefetch'], ['nextjs'])).toEqual([]);
  });
});
