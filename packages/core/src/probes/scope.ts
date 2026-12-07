// ProbeScope (SPEC §4.6, §9.7): the origins the probes may reach, always narrower than the run's
// OriginSet. An origin is kept only when it is in the OriginSet, its host is loopback (a loopback
// literal, `localhost`, or a name pinned to a loopback address) and it was started by this run
// (managed) or authorised for this run. `assertTarget` is the first of the three enforcement
// layers: it runs before every probe request, navigation and form submit.

import { isIP } from 'node:net';
import {
  canonicalProbeOrigin,
  type ProbeOriginDecision,
  type ProbeOriginStatus,
} from '@verdict/shared';
import { destinationOrigin } from '../network/origin-set.js';
import { PROBE_METHODS } from './limits.js';
import {
  ProbeRefusedError,
  type ProbeMethod,
  type ProbeRefusalCode,
  type ProbeScopeController,
  type ProbeScopeFactory,
  type ProbeScopeInput,
} from './types.js';

function bareHost(hostname: string): string {
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  return host.toLowerCase().replace(/\.$/, '');
}

function isLoopbackLiteral(host: string): boolean {
  const bare = bareHost(host);
  if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  const v4 = bare.startsWith('::ffff:') ? bare.slice('::ffff:'.length) : bare;
  return isIP(v4) === 4 && v4.startsWith('127.');
}

/**
 * `true` when the host is a loopback literal (127.0.0.0/8, [::1]), `localhost`, or a name pinned
 * to a loopback address.
 */
export function isProbeLoopbackHost(
  hostname: string,
  hostPins: Readonly<Record<string, string>>,
): boolean {
  const host = bareHost(hostname);
  if (host === '') return false;
  if (isLoopbackLiteral(host) || host === 'localhost') return true;
  const pinned = Object.entries(hostPins).find(([name]) => bareHost(name) === host)?.[1];
  return pinned !== undefined && isLoopbackLiteral(pinned);
}

/** The canonical origin (`new URL(...).origin`) of a destination URL, or null. */
function originOrNull(input: string): string | null {
  // `destinationOrigin` refuses bind-all and empty hosts; the canonical form drops default ports.
  return destinationOrigin(input) === null ? null : canonicalProbeOrigin(input);
}

/** The normalised form of a POST target: the URL without its fragment. */
function postKey(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  return copy.href;
}

function refuse(code: ProbeRefusalCode, message: string): never {
  throw new ProbeRefusedError(code, message);
}

/** Builds the probe scope of a run (plan §1.2). */
export const createProbeScope: ProbeScopeFactory = (
  input: ProbeScopeInput,
): ProbeScopeController => {
  const runOrigins: string[] = [];
  for (const raw of input.runOrigins) {
    const origin = originOrNull(raw);
    if (origin !== null && !runOrigins.includes(origin)) runOrigins.push(origin);
  }
  const managed = new Set(input.managedOrigins.flatMap((o) => originOrNull(o) ?? []));
  const authorised = new Map<string, 'pre_authorised' | 'answered'>();
  for (const [raw, how] of input.authorisedOrigins) {
    const origin = originOrNull(raw);
    if (origin !== null) authorised.set(origin, how);
  }
  const refused = new Map<string, 'declined' | 'not_answered'>();
  for (const [raw, how] of input.refusedOrigins ?? new Map<string, never>()) {
    const origin = originOrNull(raw);
    if (origin !== null) refused.set(origin, how);
  }
  const pins: Record<string, string> = {};
  for (const [name, address] of Object.entries(input.hostPins)) {
    if (isIP(bareHost(address)) !== 0) pins[bareHost(name)] = bareHost(address);
  }

  const runSet = new Set(runOrigins);
  const statusOf = (origin: string): ProbeOriginStatus => {
    if (!isProbeLoopbackHost(new URL(origin).hostname, pins)) return 'non_loopback';
    if (!runSet.has(origin)) return 'not_in_origin_set';
    if (managed.has(origin)) return 'managed';
    const how = authorised.get(origin);
    if (how !== undefined) return how;
    return refused.get(origin) ?? 'not_answered';
  };

  const decisions: ProbeOriginDecision[] = [];
  const seen = new Set<string>();
  for (const origin of [...runOrigins, ...authorised.keys()]) {
    if (seen.has(origin)) continue;
    seen.add(origin);
    decisions.push({ origin, status: statusOf(origin) });
  }
  const IN_SCOPE: ReadonlySet<ProbeOriginStatus> = new Set([
    'managed',
    'pre_authorised',
    'answered',
  ]);
  const origins = decisions.filter((d) => IN_SCOPE.has(d.status)).map((d) => d.origin);
  const inScope = new Set(origins);
  const scopePins: Record<string, string> = {};
  for (const origin of origins) {
    const host = bareHost(new URL(origin).hostname);
    const pinned = pins[host];
    if (pinned !== undefined) scopePins[host] = pinned;
  }
  const posts = new Set<string>();

  const parse = (target: string | URL): URL => {
    const href = target instanceof URL ? target.href : target;
    if (!URL.canParse(href)) refuse('invalid_url', 'Not an absolute URL');
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      refuse('invalid_url', `Unsupported scheme ${url.protocol}`);
    }
    if (url.username !== '' || url.password !== '') refuse('invalid_url', 'Credentials in URL');
    return url;
  };

  const checkOrigin = (url: URL): void => {
    if (!isProbeLoopbackHost(url.hostname, pins)) {
      refuse('non_loopback', 'The host is not loopback');
    }
    const origin = originOrNull(url.href);
    if (origin === null) refuse('invalid_url', 'The URL has no origin');
    if (inScope.has(origin)) return;
    if (!runSet.has(origin)) refuse('not_in_origin_set', 'The origin is not in the run');
    if (refused.get(origin) === 'declined') refuse('declined', 'Probes were declined');
    refuse('not_authorised', 'Probes are not authorised for the origin');
  };

  return {
    origins,
    decisions,
    hostPins: scopePins,
    has(target): boolean {
      const origin = originOrNull(target instanceof URL ? target.href : target);
      return origin !== null && inScope.has(origin);
    },
    assertTarget(target, method: ProbeMethod): URL {
      const url = parse(target);
      checkOrigin(url);
      const requested: string = method;
      const upper = requested.toUpperCase();
      if (!(PROBE_METHODS as readonly string[]).includes(upper)) {
        refuse('method_not_allowed', `Method ${upper} is not allowed`);
      }
      if (upper === 'POST' && !posts.has(postKey(url))) {
        refuse('post_not_allowed', 'POST goes only to a registered form action');
      }
      return url;
    },
    allowPost(actionUrl): void {
      const url = parse(actionUrl);
      checkOrigin(url);
      posts.add(postKey(url));
    },
  };
};
