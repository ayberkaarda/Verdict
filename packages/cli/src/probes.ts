import { normaliseProbeOrigin, ProbeOriginError, PROBE_LIMITS } from '@verdict/core';
import { canonicalProbeOrigin, PROBE_LOGIN_ATTEMPTS, PROBE_MAX_REQUESTS } from '@verdict/shared';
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
    ...probeDisclosure(loginAttempts),
  ].join(' ');
}

/**
 * The MCP approval of a Deep attach run. It gates the run only: whether `where` is probed was
 * decided by the server's `--allow-probes` launch flag (`allowProbes`, canonical origins).
 */
export function deepAttachMessage(where: string, allowProbes: readonly string[]): string {
  const origin = canonicalProbeOrigin(where);
  const shown = displayText(where);
  if (origin === null || !allowProbes.includes(origin)) {
    return `Start a Deep run against ${shown}? Security probes will not run against it: only origins named with --allow-probes when this server was started are probed.`;
  }
  return [
    `Start a Deep run against ${shown}? Active security probes run against it for this run, as allowed by --allow-probes when this server was started.`,
    ...probeDisclosure(PROBE_LOGIN_ATTEMPTS),
  ].join(' ');
}

/**
 * The MCP approval of a Deep managed run. It gates the run only: the services it starts are
 * probed only when the server's `--allow-probes` launch flag named their origins.
 */
export function deepManagedMessage(project: string, allowProbes: readonly string[]): string {
  const shown = displayText(project);
  if (allowProbes.length === 0) {
    return `Start a Deep run of ${shown}? Security probes will not run: no origin was named with --allow-probes when this server was started.`;
  }
  return [
    `Start a Deep run of ${shown}? Active security probes run for this run only against these origins, as allowed by --allow-probes when this server was started: ${allowProbes.map((origin) => displayText(origin)).join(', ')}.`,
    ...probeDisclosure(PROBE_LOGIN_ATTEMPTS),
  ].join(' ');
}

/** What probes do, in sentences. */
function probeDisclosure(loginAttempts: number): string[] {
  return [
    `Probes share a limit of ${String(PROBE_MAX_REQUESTS)} requests.`,
    'Probes may use the configured account to log in and out after the app tests finish.',
    ...(loginAttempts === 0
      ? []
      : [
          `The rate-limit check may send up to ${String(loginAttempts)} failed logins using a synthetic @example.invalid user.`,
        ]),
  ];
}
