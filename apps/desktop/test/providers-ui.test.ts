import { describe, expect, it } from 'vitest';
import { consentItems } from '../src/components/CloudConsentDialog';
import { DEMO_PROFILES, demoEstimates } from '../src/dev/demo-providers';
import { replayDemoRun, demoRunEvents } from '../src/dev/demo-run';
import { OLLAMA_CLOUD_ORIGIN, type ProviderProfile } from '../src/engine/provider-types';
import { readCalibration, readProfile, readRoles } from '../src/engine/providers-backend';
import { PHASE_SLOTS, skipReason } from '../src/ui/modes';
import {
  checkCustomBaseUrl,
  consentOriginFor,
  estimateLine,
  groupProfiles,
  keyringName,
  modeEstimate,
  profileStatus,
  roleStatus,
} from '../src/ui/providers';

function profile(id: string): ProviderProfile {
  const found = DEMO_PROFILES.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(id);
  }
  return found;
}

describe('endpoint classification', () => {
  it('treats loopback as user-trusted and requires https elsewhere', () => {
    expect(checkCustomBaseUrl('http://localhost:4000/v1')).toMatchObject({
      ok: true,
      locality: 'user-trusted',
    });
    expect(checkCustomBaseUrl('http://[::1]:8080')).toMatchObject({
      ok: true,
      locality: 'user-trusted',
    });
    expect(checkCustomBaseUrl('https://llm.example.com/v1')).toMatchObject({
      ok: true,
      locality: 'cloud',
      origin: 'https://llm.example.com',
    });
    expect(checkCustomBaseUrl('http://192.168.1.20:8000/v1')).toMatchObject({ ok: false });
    expect(checkCustomBaseUrl('http://localhost.evil.test')).toMatchObject({ ok: false });
    expect(checkCustomBaseUrl('https://user:pw@llm.example.com')).toMatchObject({ ok: false });
    expect(checkCustomBaseUrl('ftp://x')).toMatchObject({ ok: false });
    expect(checkCustomBaseUrl('')).toMatchObject({ ok: false });
  });

  it('names the exact origin that needs consent', () => {
    expect(consentOriginFor(profile('openai'))).toBe('https://api.openai.com');
    expect(consentOriginFor(profile('ollama'))).toBeNull();
    expect(
      consentOriginFor(profile('ollama'), { id: 'gpt-oss:120b-cloud', cloudBacked: true }),
    ).toBe(OLLAMA_CLOUD_ORIGIN);
    expect(consentOriginFor(profile('gateway'))).toBeNull();
  });
});

describe('status words (colour + glyph + word)', () => {
  const consents = {
    'https://api.openai.com': { origin: 'https://api.openai.com', granted: true },
  };

  it('describes profiles in the list', () => {
    expect(
      profileStatus(profile('ollama'), {}, { ok: true, latencyMs: 4, modelAvailable: true }),
    ).toEqual({
      tone: 'passed',
      word: 'connected',
      where: 'localhost:11434',
    });
    expect(
      profileStatus(profile('lm-studio'), {}, { ok: false, message: 'refused' }),
    ).toMatchObject({
      tone: 'idle',
      word: 'not running',
    });
    expect(profileStatus(profile('openai'), consents, undefined)).toMatchObject({
      tone: 'passed',
      word: 'key in keyring · consent given',
    });
    expect(profileStatus(profile('openai'), {}, undefined)).toMatchObject({
      tone: 'warn',
      word: 'key in keyring · needs consent',
    });
    expect(profileStatus(profile('anthropic'), {}, undefined)).toMatchObject({
      tone: 'idle',
      word: 'no key',
    });
  });

  it('describes roles for the top bar', () => {
    expect(roleStatus(undefined, undefined, null, {}, undefined)).toEqual({
      tone: 'idle',
      word: 'No model',
    });
    expect(
      roleStatus(profile('openai'), 'gpt-4.1', 'https://api.openai.com', {}, undefined),
    ).toEqual({
      tone: 'warn',
      word: 'needs consent',
    });
    expect(
      roleStatus(
        profile('anthropic'),
        'claude',
        'https://api.anthropic.com',
        {
          'https://api.anthropic.com': { origin: 'https://api.anthropic.com', granted: true },
        },
        undefined,
      ),
    ).toEqual({ tone: 'warn', word: 'needs key' });
    expect(roleStatus(profile('ollama'), 'qwen', null, {}, { ok: false, message: 'x' })).toEqual({
      tone: 'failed',
      word: 'unreachable',
    });
    expect(
      roleStatus(profile('openai'), 'gpt-4.1', 'https://api.openai.com', consents, undefined),
    ).toEqual({
      tone: 'passed',
      word: 'gpt-4.1',
    });
  });

  it('groups profiles as Local, Cloud · API key and Custom, without templates', () => {
    const groups = groupProfiles(DEMO_PROFILES);
    expect(groups.map((group) => group.profiles.map((entry) => entry.id))).toEqual([
      ['ollama', 'lm-studio'],
      ['openai', 'anthropic', 'gemini', 'groq', 'openrouter'],
      ['gateway'],
    ]);
  });

  it('names the OS keyring', () => {
    expect(keyringName('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe(
      'Windows Credential Manager',
    );
    expect(keyringName('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('the macOS Keychain');
    expect(keyringName('Mozilla/5.0 (X11; Linux x86_64)')).toBe('the system keyring');
  });
});

describe('calibrated estimates', () => {
  it('shows "~N tests on this machine", including estimates below 5', () => {
    const calibration = readCalibration(
      { tokensPerSec: 12, estimatedTests: { quick: 2.4, deep: 40 } },
      1,
    );
    expect(modeEstimate(calibration, 'quick')).toBe(2);
    expect(modeEstimate(calibration, 'standard')).toBeUndefined();
    expect(estimateLine(2)).toBe('~2 tests on this machine');
    expect(estimateLine(1)).toBe('~1 test on this machine');
    expect(estimateLine(18)).toBe('~18 tests on this machine');
  });

  it('accepts a single Quick estimate from the engine', () => {
    expect(readCalibration({ tokensPerSec: 41, estimatedTests: 9 }, 5)).toEqual({
      tokensPerSec: 41,
      estimatedTests: { quick: 9 },
      measuredAt: 5,
      estimated: false,
    });
  });

  it('follows calibratedMaxTests in the demo (SPEC §3.5)', () => {
    expect(demoEstimates(41).quick).toBe(9);
    expect(demoEstimates(400).quick).toBe(25);
  });
});

describe('engine result readers', () => {
  // Field filtering only. That the engine never puts a key in a response at all is asserted on
  // the serialized JSON-RPC responses in packages/core/test/engine/providers-handlers.test.ts.
  it('drops fields it does not know from a profile', () => {
    const value = readProfile({
      id: 'openai',
      label: 'OpenAI',
      adapter: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      locality: 'cloud',
      keyStored: true,
      builtIn: true,
      apiKey: 'sk-should-not-pass',
    });
    expect(JSON.stringify(value)).not.toContain('sk-should-not-pass');
    expect(() => readProfile({ id: 'x' })).toThrow();
    expect(() => readProfile({ ...value, locality: 'remote' })).toThrow();
  });

  it('reads role bindings with unset roles', () => {
    expect(readRoles({ planner: { profileId: 'ollama', model: 'qwen' }, analyzer: null })).toEqual({
      planner: { profileId: 'ollama', model: 'qwen' },
      analyzer: null,
    });
  });
});

describe('consent dialog content', () => {
  it('states what leaves the machine', () => {
    const items = consentItems({ role: 'analyzer' }).join(' ');
    expect(items).toContain('Redacted source excerpts');
    expect(items).toContain('ARIA snapshots');
    expect(items).toContain('log lines');
  });
});

describe('model phases', () => {
  const slot = (phase: string) => {
    const found = PHASE_SLOTS.find((entry) => entry.phase === phase);
    if (found === undefined) {
      throw new Error(phase);
    }
    return found;
  };

  it('says "no model" only when the role has none', () => {
    const models = { planner: true, analyzer: true };
    expect(skipReason(slot('planning'), 'quick', false, models)).toBe('skipped');
    expect(skipReason(slot('generating'), 'quick', false, { planner: false, analyzer: true })).toBe(
      'no model',
    );
    expect(skipReason(slot('analyzing'), 'quick', false, models)).toBe('later phase');
  });

  it('plans and generates in the demo run when a planner is configured', () => {
    const events = demoRunEvents({ planner: true });
    const times = events.map((entry) => entry.atMs);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    const run = replayDemoRun({ runId: '42', startedAt: 0 }, events);
    expect(run.status).toBe('completed');
    expect(run.phases.planning?.status).toBe('done');
    expect(run.phases.generating?.status).toBe('done');
    expect(run.tests).toHaveLength(21);
    // A generated spec starts running before generation has finished.
    const generateDone = run.phases.generating?.endedMs ?? 0;
    const firstGenerated = events.find(
      (entry) => entry.event.type === 'test_started' && entry.event.testId.startsWith('gen-'),
    );
    expect(firstGenerated?.atMs).toBeLessThan(generateDone);
  });
});
