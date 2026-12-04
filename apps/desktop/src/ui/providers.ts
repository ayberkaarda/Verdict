/**
 * Pure provider presentation rules: origins, locality, consent needs, list grouping and the
 * status words shown next to profiles and roles (SPEC §3.5, §4.8; DESIGN.md Settings).
 */
import {
  type CalibrationResult,
  type ConnectionTestResult,
  type ConsentStatus,
  type EndpointLocality,
  type LlmRole,
  OLLAMA_CLOUD_ORIGIN,
  type ProviderModel,
  type ProviderProfile,
} from '../engine/provider-types';
import type { RunMode } from '../engine/run-events';

export const ROLE_INFO: Record<LlmRole, { label: string; purpose: string }> = {
  planner: { label: 'Planner', purpose: 'Turns crawled pages into TestSpecs' },
  analyzer: { label: 'Analyzer', purpose: 'Explains failures and drafts patches' },
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parse(baseUrl: string): URL | null {
  try {
    return new URL(baseUrl);
  } catch {
    return null;
  }
}

/** `scheme://host[:port]` of a base URL, `null` when it does not parse. */
export function originOf(baseUrl: string): string | null {
  const url = parse(baseUrl);
  return url === null || url.origin === 'null' ? null : url.origin;
}

/** `host[:port]` for compact display. */
export function hostOf(baseUrlOrOrigin: string): string {
  return parse(baseUrlOrOrigin)?.host ?? baseUrlOrOrigin;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
}

export type BaseUrlCheck =
  | { ok: true; origin: string; locality: Exclude<EndpointLocality, 'local'> }
  | { ok: false; message: string };

/**
 * Classifies the base URL of a custom profile the way the engine will: loopback is a
 * user-trusted endpoint (http allowed), anything else is a cloud provider and must use https.
 * The engine checks again on the connected address; this only gives early feedback.
 */
export function checkCustomBaseUrl(input: string): BaseUrlCheck {
  const value = input.trim();
  if (value === '') {
    return {
      ok: false,
      message: 'Enter the server’s base URL, for example http://localhost:4000/v1.',
    };
  }
  const url = parse(value);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return { ok: false, message: 'Use an http:// or https:// URL.' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, message: 'Leave credentials out of the URL; add the key below instead.' };
  }
  if (isLoopbackHost(url.hostname)) {
    return { ok: true, origin: url.origin, locality: 'user-trusted' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, message: 'Servers that are not on this machine must use https://.' };
  }
  return { ok: true, origin: url.origin, locality: 'cloud' };
}

/** Locality of a role's choice: a cloud-backed model is cloud even on a loopback endpoint. */
export function effectiveLocality(
  profile: ProviderProfile,
  model: ProviderModel | undefined,
): EndpointLocality {
  return model?.cloudBacked === true ? 'cloud' : profile.locality;
}

/**
 * The origin that needs a stored consent before any request for this profile (and model) is
 * sent, or `null` when none is needed (SPEC §4.8).
 */
export function consentOriginFor(profile: ProviderProfile, model?: ProviderModel): string | null {
  if (profile.locality === 'cloud') {
    return originOf(profile.baseUrl);
  }
  return model?.cloudBacked === true ? OLLAMA_CLOUD_ORIGIN : null;
}

export function hasConsent(
  consents: Readonly<Record<string, ConsentStatus>>,
  origin: string | null,
): boolean {
  return origin === null || consents[origin]?.granted === true;
}

export type ProfileGroup = 'local' | 'cloud' | 'custom';

export const GROUP_LABEL: Record<ProfileGroup, string> = {
  local: 'Local',
  cloud: 'Cloud · API key',
  custom: 'Custom',
};

export function profileGroup(profile: ProviderProfile): ProfileGroup {
  if (!profile.builtIn) {
    return 'custom';
  }
  return profile.locality === 'cloud' ? 'cloud' : 'local';
}

/** Built-in templates without a base URL ("Custom OpenAI-compatible") become "Add profile". */
export function isTemplate(profile: ProviderProfile): boolean {
  return profile.baseUrl.trim() === '';
}

export function groupProfiles(
  profiles: readonly ProviderProfile[],
): { group: ProfileGroup; profiles: ProviderProfile[] }[] {
  const order: ProfileGroup[] = ['local', 'cloud', 'custom'];
  return order.map((group) => ({
    group,
    profiles: profiles.filter((profile) => !isTemplate(profile) && profileGroup(profile) === group),
  }));
}

export type StatusTone = 'passed' | 'failed' | 'warn' | 'idle';

/** A status as dot colour + glyph (filled or ring) + word; never colour alone. */
export interface StatusWord {
  tone: StatusTone;
  word: string;
}

/** The line under a profile in the list: where it points and its state. */
export function profileStatus(
  profile: ProviderProfile,
  consents: Readonly<Record<string, ConsentStatus>>,
  test: ConnectionTestResult | undefined,
): StatusWord & { where: string | null } {
  if (profile.locality !== 'cloud') {
    const where = hostOf(profile.baseUrl);
    if (test === undefined) {
      return { tone: 'idle', word: 'not checked', where };
    }
    // A local server that is not running is a state, not an error, until a role depends on it.
    return test.ok
      ? { tone: 'passed', word: 'connected', where }
      : { tone: 'idle', word: 'not running', where };
  }
  const consented = hasConsent(consents, originOf(profile.baseUrl));
  const keyWord = profile.keyStorage === 'session' ? 'key for this session' : 'key in keyring';
  if (!profile.keyStored) {
    return { tone: 'idle', word: consented ? 'no key · consent given' : 'no key', where: null };
  }
  if (!consented) {
    return { tone: 'warn', word: `${keyWord} · needs consent`, where: null };
  }
  if (test !== undefined && !test.ok) {
    return { tone: 'failed', word: `${keyWord} · connection failed`, where: null };
  }
  return { tone: 'passed', word: `${keyWord} · consent given`, where: null };
}

/** The state of one role for the top bar and the Dashboard. */
export function roleStatus(
  profile: ProviderProfile | undefined,
  model: string | undefined,
  consentOrigin: string | null,
  consents: Readonly<Record<string, ConsentStatus>>,
  test: ConnectionTestResult | undefined,
): StatusWord {
  if (model === undefined) {
    return { tone: 'idle', word: 'No model' };
  }
  if (profile === undefined) {
    return { tone: 'failed', word: 'profile missing' };
  }
  if (!hasConsent(consents, consentOrigin)) {
    return { tone: 'warn', word: 'needs consent' };
  }
  if (profile.locality === 'cloud' && !profile.keyStored) {
    return { tone: 'warn', word: 'needs key' };
  }
  if (test !== undefined && !test.ok) {
    return { tone: 'failed', word: 'unreachable' };
  }
  return { tone: 'passed', word: model === '' ? 'default model' : model };
}

export const LOCALITY_LABEL: Record<EndpointLocality, string> = {
  local: 'Local',
  'user-trusted': 'User-trusted endpoint',
  cloud: 'Cloud model',
};

/** Name of the OS secret store for the keyring note. */
export function keyringName(userAgent: string): string {
  if (/Windows/i.test(userAgent)) {
    return 'Windows Credential Manager';
  }
  if (/Mac OS X|Macintosh/i.test(userAgent)) {
    return 'the macOS Keychain';
  }
  return 'the system keyring';
}

/** The calibrated estimate for a mode, if the engine provided one. */
export function modeEstimate(
  calibration: CalibrationResult | undefined,
  mode: RunMode,
): number | undefined {
  const value = calibration?.estimatedTests[mode];
  return value === undefined || !Number.isFinite(value)
    ? undefined
    : Math.max(0, Math.round(value));
}

/** "~18 tests on this machine"; estimates below 5 are shown as they are (SPEC §3.5). */
export function estimateLine(count: number): string {
  return `~${String(count)} ${count === 1 ? 'test' : 'tests'} on this machine`;
}

export function tokensPerSecText(value: number): string {
  return `${value >= 100 ? String(Math.round(value)) : value.toFixed(value >= 10 ? 0 : 1)} tok/s`;
}
