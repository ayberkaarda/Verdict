import { normaliseProbeOrigin, ProbeOriginError, PROBE_LIMITS } from '@verdict/core';
import { PROBE_LOGIN_ATTEMPTS, PROBE_MAX_REQUESTS } from '@verdict/shared';
import { displayText } from './display-text.js';

/** Each flag names a loopback origin. Invalid values may contain credentials. */
export function parseProbeOrigins(origins: readonly string[] = []): string[] | { error: string } {
  const canonical = new Set<string>();
  try {
    for (const origin of origins) canonical.add(normaliseProbeOrigin(origin));
  } catch (error) {
    const detail = error instanceof ProbeOriginError ? error.message : 'invalid probe origin';
    return { error: `--allow-probes takes a plain loopback http(s) origin: ${detail}` };
  }
  if (canonical.size > PROBE_LIMITS.maxAuthorisedOrigins) {
    return {
      error: `--allow-probes takes up to ${String(PROBE_LIMITS.maxAuthorisedOrigins)} distinct origins`,
    };
  }
  return [...canonical];
}

export function probeApprovalMessage(
  where: string,
  loginAttempts: number = PROBE_LOGIN_ATTEMPTS,
): string {
  return [
    `Allow active security probes against ${displayText(where)} for this run?`,
    `Probes share a limit of ${String(PROBE_MAX_REQUESTS)} requests.`,
    'Probes may use the configured account to log in and out after the app tests finish.',
    ...(loginAttempts === 0
      ? []
      : [
          `The rate-limit check may send up to ${String(loginAttempts)} failed logins using a synthetic @example.invalid user.`,
        ]),
  ].join(' ');
}
