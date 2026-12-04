import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FindingSchema, TestSpecSchema, type StepInput, type TestSpec } from '@verdict/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createBrowserPool,
  EvidenceWriter,
  healedSpec,
  parseFingerprint,
  runSpec,
  runSpecWithRetry,
  type BrowserPool,
  type RunSpecOptions,
  type StepFingerprint,
} from '../../src/browser/index.js';
import { parseAriaLine, textSimilarity } from '../../src/browser/fingerprint.js';
import { MAX_HEAL_CANDIDATES } from '../../src/browser/self-heal.js';
import { OriginSet } from '../../src/network/index.js';
import { createRedactor } from '../../src/security/index.js';
import { startHealApp } from './heal-fixtures.js';
import type { TestServer } from './servers.js';

// Flaky retry (SPEC §9.1), locator fingerprints (SPEC §5.2) and self-heal (SPEC §9.2) in
// headless Chromium against local pages.

const redactor = createRedactor({});
const poolController = new AbortController();
let app: TestServer;
let pool: BrowserPool;
let dir: string;
let evidence: EvidenceWriter;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'verdict-heal-'));
  evidence = (await EvidenceWriter.open(dir)).scope('runs', 'heal-run');
  app = await startHealApp();
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
}, 60_000);

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

function options(overrides: Partial<RunSpecOptions> = {}): RunSpecOptions {
  return {
    baseUrl: app.origin,
    originSet: new OriginSet([app.origin]),
    evidence,
    redactor,
    signal: new AbortController().signal,
    actionTimeoutMs: 1500,
    testTimeoutMs: 20_000,
    ...overrides,
  };
}

let counter = 0;
function spec(steps: StepInput[], title = 'heal'): TestSpec {
  counter += 1;
  return TestSpecSchema.parse({
    slug: `heal-${String(counter)}`,
    title,
    category: 'form',
    priority: 'p1',
    requiresAuth: false,
    origin: 'llm',
    steps,
  });
}

/** The kept spec: fill the nickname, save, check the status line. */
function profileSpec(path: string): TestSpec {
  return spec([
    { action: 'goto', path },
    { action: 'fill', target: { by: 'placeholder', text: 'Your nickname' }, value: 'ada' },
    { action: 'click', target: { by: 'role', role: 'button', name: 'Save profile' } },
    { action: 'expect_text', target: { by: 'testid', id: 'status' }, text: 'Saved ada' },
  ]);
}

/** Fingerprints of the last passing run on the original page. */
async function passingFingerprints(): Promise<StepFingerprint[]> {
  const result = await runSpec(pool, profileSpec('/profile'), options());
  expect(result.status).toBe('passed');
  return result.fingerprints ?? [];
}

describe('fingerprint helpers', () => {
  it('reads role and name from an ARIA snapshot line', () => {
    expect(parseAriaLine('- button "Save profile"')).toEqual({
      role: 'button',
      name: 'Save profile',
    });
    expect(parseAriaLine('- textbox "Email \\"x\\"":\n  - /placeholder: you')).toEqual({
      role: 'textbox',
      name: 'Email "x"',
    });
    expect(parseAriaLine('- heading "Profile" [level=2]')).toEqual({
      role: 'heading',
      name: 'Profile',
    });
    expect(parseAriaLine('- paragraph: Para')).toEqual({ role: 'paragraph', name: null });
    expect(parseAriaLine('- text: Div text')).toEqual({ role: null, name: null });
  });

  it('scores text similarity case- and whitespace-insensitively', () => {
    expect(textSimilarity('Save  profile', 'save profile')).toBe(1);
    expect(textSimilarity('Save profile', 'Store profile')).toBeLessThan(0.8);
    expect(textSimilarity('Nickname', 'Nick name')).toBeGreaterThanOrEqual(0.8);
    expect(textSimilarity(null, 'x')).toBe(0);
  });

  it('rejects a malformed persisted fingerprint', () => {
    expect(parseFingerprint({ role: 'button' })).toBeNull();
  });
});

describe('locator fingerprints', () => {
  it('records the element of every locator step of a passing test', async () => {
    const fingerprints = await passingFingerprints();
    expect(fingerprints.map((entry) => entry.stepIndex)).toEqual([1, 2, 3]);
    const [fill, click, text] = fingerprints.map((entry) => entry.fingerprint);
    expect(fill).toEqual({
      role: 'textbox',
      name: 'Nickname',
      testId: null,
      label: 'Nickname',
      placeholder: 'Your nickname',
      inputType: 'text',
      inputName: 'nick',
      nearbyText: 'Profile',
      tag: 'input',
    });
    expect(click).toEqual({
      role: 'button',
      name: 'Save profile',
      testId: 'save-profile',
      label: null,
      placeholder: null,
      inputType: null,
      inputName: null,
      nearbyText: 'Profile',
      tag: 'button',
    });
    expect(text).toMatchObject({ role: 'paragraph', testId: 'status', tag: 'p' });
    for (const entry of fingerprints) expect(parseFingerprint(entry.fingerprint)).not.toBeNull();
  }, 30_000);

  it('returns no fingerprints for a failing test', async () => {
    const result = await runSpec(pool, profileSpec('/profile-renamed'), options());
    expect(result.status).toBe('failed');
    expect(result.fingerprints).toEqual([]);
  }, 30_000);
});

describe('self-heal', () => {
  it('heals a renamed button that kept its test id and proposes the new locator', async () => {
    const fingerprints = await passingFingerprints();
    const kept = profileSpec('/profile-renamed');
    const before = structuredClone(kept);
    const result = await runSpec(pool, kept, options({ healFingerprints: fingerprints }));
    expect(result.status).toBe('passed');
    expect(result.healed).toBe(true);
    expect(result.heals).toEqual([
      {
        stepIndex: 2,
        oldLocator: { by: 'role', role: 'button', name: 'Save profile' },
        newLocator: { by: 'role', role: 'button', name: 'Store profile' },
        matched: ['testId', 'nearbyText'],
      },
    ]);
    expect(result.locatorUpdate).toBeNull();
    // The test continued past the healed click.
    expect(result.actionHistory.at(-1)).toMatchObject({ stepIndex: 3, ok: true });
    expect(result.actionHistory.find((e) => e.stepIndex === 2)?.target).toContain(
      'healed to role=button "Store profile"',
    );
    // The stored spec is untouched; the proposal is a new spec object.
    expect(kept).toEqual(before);
    const proposed = healedSpec(kept, result.heals ?? []);
    expect(proposed).not.toBe(kept);
    expect(proposed.steps[2]).toEqual({
      action: 'click',
      target: { by: 'role', role: 'button', name: 'Store profile' },
    });
    expect(kept).toEqual(before);
    // The healed element is fingerprinted for the next revision.
    expect(result.fingerprints?.find((e) => e.stepIndex === 2)?.fingerprint.name).toBe(
      'Store profile',
    );
  }, 30_000);

  it('heals a changed placeholder from the surviving label and name', async () => {
    const fingerprints = await passingFingerprints();
    const result = await runSpec(
      pool,
      profileSpec('/profile-placeholder'),
      options({ healFingerprints: fingerprints }),
    );
    expect(result.status).toBe('passed');
    expect(result.heals).toHaveLength(1);
    expect(result.heals?.[0]).toMatchObject({
      stepIndex: 1,
      newLocator: { by: 'placeholder', text: 'Pick a nickname' },
    });
    expect(result.heals?.[0]?.matched).toEqual(
      expect.arrayContaining(['inputName', 'label', 'name', 'nearbyText']),
    );
  }, 30_000);

  it('refuses a heal when the test id is gone and a look-alike button exists', async () => {
    const fingerprints = await passingFingerprints();
    const result = await runSpec(
      pool,
      profileSpec('/profile-lookalike'),
      options({ healFingerprints: fingerprints }),
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.heals).toEqual([]);
    expect(result.failedStepIndex).toBe(2);
    expect(result.errorMessage).toContain('locator update needed');
    expect(result.locatorUpdate?.reason).toBe('no_surviving_identifier');
    expect(result.locatorUpdate?.fingerprint.testId).toBe('save-profile');
    expect(result.locatorUpdate?.candidates.map((c) => c.fingerprint.name).sort()).toEqual([
      'Save profile copy',
      'Store profile',
    ]);
    expect(result.locatorUpdate?.candidates.every((c) => !c.qualified)).toBe(true);
    expect(result.evidence.map((e) => e.kind)).toContain('aria_snapshot');
  }, 30_000);

  it('refuses an ambiguous heal', async () => {
    const fingerprints = await passingFingerprints();
    const result = await runSpec(
      pool,
      profileSpec('/profile-twins'),
      options({ healFingerprints: fingerprints }),
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.errorMessage).toContain('locator update needed');
    expect(result.locatorUpdate?.reason).toBe('ambiguous');
    expect(result.locatorUpdate?.candidates.filter((c) => c.qualified)).toHaveLength(2);
  }, 30_000);

  it('examines every candidate: a second match beyond the first thirty makes the heal ambiguous', async () => {
    const fingerprints = await passingFingerprints();
    const result = await runSpec(
      pool,
      profileSpec('/profile-crowd?n=40'),
      options({ healFingerprints: fingerprints }),
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.locatorUpdate?.reason).toBe('ambiguous');
  }, 30_000);

  it('refuses to heal when the candidates exceed the cap', async () => {
    const fingerprints = await passingFingerprints();
    const result = await runSpec(
      pool,
      profileSpec(`/profile-crowd?n=${String(MAX_HEAL_CANDIDATES)}`),
      options({ healFingerprints: fingerprints }),
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.locatorUpdate?.reason).toBe('too_many_candidates');
  }, 30_000);

  /** Fingerprints of a passing click on the `/ident` button, then a heal attempt on another. */
  async function healAcross(
    before: { id: string; name: string },
    after: { id: string; name: string },
    run: RunSpecOptions = options(),
  ) {
    const clickSpec = (query: { id: string; name: string }) =>
      spec([
        { action: 'goto', path: `/ident?id=${query.id}&name=${encodeURIComponent(query.name)}` },
        { action: 'click', target: { by: 'role', role: 'button', name: before.name } },
      ]);
    const passing = await runSpec(pool, clickSpec(before), run);
    expect(passing.status).toBe('passed');
    return runSpec(pool, clickSpec(after), {
      ...run,
      healFingerprints: passing.fingerprints ?? [],
    });
  }

  it('does not match test ids that only agree on their truncated prefix', async () => {
    const prefix = 'a'.repeat(130);
    const result = await healAcross(
      { id: `${prefix}save`, name: 'Save profile' },
      { id: `${prefix}drop`, name: 'Delete account' },
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.locatorUpdate?.reason).toBe('no_surviving_identifier');
  }, 30_000);

  it('still heals from a long test id that survived in full', async () => {
    const id = `${'a'.repeat(130)}save`;
    const result = await healAcross({ id, name: 'Save profile' }, { id, name: 'Store profile' });
    expect(result.status).toBe('passed');
    expect(result.heals?.[0]?.matched).toContain('testId');
  }, 30_000);

  it('does not match test ids that only agree once redacted', async () => {
    const run = options({
      redactor: createRedactor({ dynamicSecrets: ['alphaSecret1', 'omegaSecret2'] }),
    });
    const result = await healAcross(
      { id: 'save-alphaSecret1', name: 'Save profile' },
      { id: 'save-omegaSecret2', name: 'Delete account' },
      run,
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.locatorUpdate?.reason).toBe('no_surviving_identifier');
  }, 30_000);

  it('never heals without fingerprints', async () => {
    const result = await runSpec(pool, profileSpec('/profile-renamed'), options());
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
    expect(result.heals).toEqual([]);
    expect(result.locatorUpdate).toBeNull();
    expect(result.errorMessage).toContain('No visible element matches role=button "Save profile"');
    expect(result.errorMessage).not.toContain('locator update needed');
  }, 30_000);

  it('does not use a fingerprint recorded for another step', async () => {
    const fingerprints = await passingFingerprints();
    const elsewhere = fingerprints.map((entry) => ({ ...entry, stepIndex: entry.stepIndex + 10 }));
    const result = await runSpec(
      pool,
      profileSpec('/profile-renamed'),
      options({ healFingerprints: elsewhere }),
    );
    expect(result.status).toBe('failed');
    expect(result.healed).toBe(false);
  }, 30_000);
});

describe('flaky retry', () => {
  function continueSpec(path: string): TestSpec {
    return spec(
      [
        { action: 'goto', path },
        { action: 'click', target: { by: 'role', role: 'button', name: 'Continue' } },
      ],
      `Continue on ${path}`,
    );
  }

  it('reports a test that passes on its retry as flaky with a runner finding', async () => {
    // Attempt 1 leaves a cookie and a localStorage sentinel; the page offers its button only to a
    // context without them, so the retry passes only in a fresh browser context.
    const flaky = continueSpec('/fresh?key=once');
    const result = await runSpecWithRetry(pool, flaky, options());
    expect(result.status).toBe('flaky');
    expect(result.attempts).toBe(2);
    expect(result.attemptResults.map((r) => r.status)).toEqual(['failed', 'passed']);
    const first = result.attemptResults[0];
    expect(first?.evidence.length).toBeGreaterThan(0);
    expect(result.evidence).toEqual([...(first?.evidence ?? [])]);
    expect(result.fingerprints?.map((e) => e.stepIndex)).toEqual([1]);

    const finding = result.runnerFinding;
    expect(finding).toMatchObject({ source: 'runner', category: 'flaky', severity: 'low' });
    expect(finding?.observations[0]?.text).toContain('Attempt 1 failed at step 2 (click)');
    expect(finding?.observations[0]?.evidencePaths).toEqual(first?.evidence.map((e) => e.path));
    // With ids assigned, the draft is a valid persisted finding.
    expect(() =>
      FindingSchema.parse({
        ...finding,
        id: 'f1',
        runId: 'r1',
        resultId: 't1',
        pageId: null,
        observations: (finding?.observations ?? []).map((o) => ({
          text: o.text,
          evidenceIds: ['e1'],
        })),
      }),
    ).not.toThrow();
  }, 30_000);

  it('fails a test that fails its retry, keeping the evidence of both attempts', async () => {
    const result = await runSpecWithRetry(pool, continueSpec('/broken'), options());
    expect(result.status).toBe('failed');
    expect(result.attempts).toBe(2);
    expect(result.runnerFinding).toBeNull();
    const [first, second] = result.attemptResults;
    expect(first?.status).toBe('failed');
    expect(second?.status).toBe('failed');
    const paths = result.evidence.map((e) => e.path);
    expect(paths).toHaveLength((first?.evidence.length ?? 0) + (second?.evidence.length ?? 0));
    expect(new Set(paths).size).toBe(paths.length);
    expect(second?.evidence.every((e) => e.path.includes('attempt-2'))).toBe(true);
    for (const path of paths) expect((await stat(path)).isFile()).toBe(true);
  }, 30_000);

  it('keeps the failure of attempt 1 when the retry is cancelled', async () => {
    const controller = new AbortController();
    const result = await runSpecWithRetry(
      pool,
      continueSpec('/broken'),
      options({ signal: controller.signal }),
      {
        onFirstAttempt: (first) => {
          expect(first.status).toBe('failed');
          // The run is cancelled while the retry waits for the missing button.
          setTimeout(() => {
            controller.abort();
          }, 300);
        },
      },
    );
    expect(result.status).toBe('failed');
    expect(result.cancelled).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.retryInterrupted).toBe('cancelled');
    expect(result.failedStepIndex).toBe(1);
    expect(result.errorMessage).toContain('Continue');
    expect(result.runnerFinding).toBeNull();
    const [first, second] = result.attemptResults;
    expect(second?.status).toBe('skipped');
    expect(result.evidence).toEqual(first?.evidence);
    expect(result.evidence.length).toBeGreaterThan(0);
  }, 30_000);

  it('does not retry a passing test', async () => {
    const result = await runSpecWithRetry(pool, continueSpec('/flaky?key=warm'), options());
    // The first request per key has no button; the second run of this key passes at once.
    expect(result.status).toBe('flaky');
    const again = await runSpecWithRetry(pool, continueSpec('/flaky?key=warm'), options());
    expect(again.status).toBe('passed');
    expect(again.attempts).toBe(1);
    expect(again.attemptResults).toHaveLength(1);
    expect(again.runnerFinding).toBeNull();
  }, 30_000);
});
