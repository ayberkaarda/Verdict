import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { PathPolicy } from '../../../src/policy/path-policy.js';
import { runSast } from '../../../src/scanner/sast/index.js';
import { assertCandidateVariant } from '../../../src/scanner/types.js';

interface FixtureCase {
  readonly ruleId: string;
  readonly path: string;
  readonly line: number;
}

const fixtureRoot = fileURLToPath(new URL('../../../../../fixtures/scanner-app/', import.meta.url));

it('detects every seeded issue and leaves the safe corpus clean', async () => {
  const paths = await PathPolicy.create(fixtureRoot);
  const bugs = JSON.parse(await paths.readFile('bugs.json')) as readonly FixtureCase[];
  const safe = JSON.parse(await paths.readFile('safe.json')) as readonly FixtureCase[];
  const registered: string[] = [];
  const result = await runSast({
    paths,
    signal: new AbortController().signal,
    registerSecrets: (values) => registered.push(...values),
  });

  expect(result.status).toBe('completed');
  const key = ({ ruleId, path, line }: FixtureCase): string => `${ruleId}:${path}:${String(line)}`;
  const detected = result.candidates.flatMap(({ ruleId, target, locations }) =>
    locations.map(({ line }) => key({ ruleId, path: target, line })),
  );
  expect(detected).toEqual(expect.arrayContaining(bugs.map(key)));
  expect(detected.filter((entry) => safe.map(key).includes(entry))).toEqual([]);
  expect(result.candidates.filter(({ target }) => target.startsWith('src/safe/'))).toEqual([]);
  expect(result.candidates).toHaveLength(bugs.length);
  for (const { ruleId } of bugs) {
    expect(safe.filter((entry) => entry.ruleId === ruleId).length).toBeGreaterThanOrEqual(2);
  }

  // The three seeded secrets reach the redactor and never the candidate text.
  expect(registered).toHaveLength(3);
  for (const candidate of result.candidates) {
    expect(() => {
      assertCandidateVariant(candidate);
    }).not.toThrow();
    const text = JSON.stringify(candidate);
    for (const value of registered) expect(text).not.toContain(value);
  }
}, 20_000);
