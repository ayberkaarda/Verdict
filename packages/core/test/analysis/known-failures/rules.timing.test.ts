import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { knownFailureRules } from '../../../src/analysis/known-failures/rules.js';

const mebibyte = 1024 * 1024;
const almostMatches = 'Missing environment variable: '.concat(
  'A'.repeat(129),
  ' process.env.DATABASE_URL is defined EADDRINUSEFUL ECONNREFUSEDLY loading chunk 123 failedOver',
  ' Mixed Content check passed No Access-Control-Allow-Origin configured Hydration mismatches',
  ' MongoServerSelectionErrorCode UnhandledPromiseRejectionWarnings ERR_CONNECTION_REFUSEDLY\n',
);

function nearMisses(size: number): string[] {
  const prefix = 'HTTP 404 /assets/';
  const suffix = '.jsX';
  const path = 'x.'.repeat(Math.ceil(size / 2)).slice(0, size - prefix.length - suffix.length);
  const log = almostMatches.repeat(Math.floor(size / almostMatches.length)).padEnd(size, '!');
  return [log, `${prefix}${path}${suffix}`];
}

it('scans 1 MiB near-misses within a linear-time budget', () => {
  const patterns = new Set(knownFailureRules.map((rule) => rule.match));
  const scan = (inputs: string[]): number => {
    let matches = 0;
    const started = performance.now();
    for (const pattern of patterns) {
      for (const input of inputs) {
        if (typeof pattern === 'string' ? input.includes(pattern) : pattern.test(input)) matches += 1;
      }
    }
    const elapsed = performance.now() - started;
    expect(matches).toBe(0);
    return elapsed;
  };

  const half = nearMisses(mebibyte / 2);
  const full = nearMisses(mebibyte);
  scan(full);
  const halfTime = Math.min(scan(half), scan(half), scan(half));
  const fullTime = Math.min(scan(full), scan(full), scan(full));

  expect(fullTime).toBeLessThan(1000);
  expect(fullTime).toBeLessThan(3 * halfTime + 20);
});
