// IDOR by id manipulation (SPEC §9.7, `probe.idor.id-manipulation`): logs in with the configured
// test account, takes up to four URLs with a numeric id segment the user reached, and for each
// one whose anonymous request is refused while the user's own request succeeds, requests up to
// three neighbouring ids (+1, -1, +2, -2) the user did not reach. A neighbour served with the same
// shape (JSON keys or page title) is reported: deterministic (0.85) only with an ownership signal
// (the own response names the user and the neighbour's does not, or the neighbour names a
// different email-like owner), otherwise unverified (0.6, not scored). Target: the path with the
// id segment templated as `{id}`.

import { idorCandidate } from '../limits.js';
import type {
  ProbeCheck,
  ProbeCheckContext,
  ProbeIdentity,
  ProbeResponse,
  ProbeSession,
} from '../types.js';
import {
  emailsIn,
  ensureBudget,
  guarded,
  notRun,
  refusesAnonymous,
  servesContent,
  shapeOf,
  tryGet,
} from './shared.js';

/** Id URLs probed at most. */
export const IDOR_MAX_URLS = 4;
/** Neighbouring ids requested per URL at most. */
export const IDOR_MAX_NEIGHBOURS = 3;

const NUMERIC = /^\d{1,12}$/;

interface IdUrl {
  readonly url: URL;
  readonly segments: readonly string[];
  /** Index of the id segment in `segments`. */
  readonly index: number;
  readonly id: number;
  /** `origin + pathname` with the id segment as `{id}`. */
  readonly template: string;
}

function idUrlOf(url: URL): IdUrl | null {
  const segments = url.pathname.split('/');
  for (let index = segments.length - 1; index >= 1; index -= 1) {
    const segment = segments[index] ?? '';
    if (!NUMERIC.test(segment)) continue;
    const templated = [...segments];
    templated[index] = '{id}';
    return {
      url,
      segments,
      index,
      id: Number(segment),
      template: url.origin + templated.join('/'),
    };
  }
  return null;
}

function withId(target: IdUrl, id: number): URL {
  const segments = [...target.segments];
  segments[target.index] = String(id);
  const url = new URL(target.url.href);
  url.pathname = segments.join('/');
  return url;
}

/** The ownership signal of a neighbour response (see the module comment). */
function ownershipSignal(own: string, neighbour: string, identity: ProbeIdentity): boolean {
  if (identity.mentions(own) && !identity.mentions(neighbour)) return true;
  const ownEmails = emailsIn(own);
  return [...emailsIn(neighbour)].some((email) => !ownEmails.has(email));
}

async function probeTarget(
  context: ProbeCheckContext<'idor'>,
  target: IdUrl,
  ownIds: ReadonlySet<number> | undefined,
  own: ProbeSession,
  who: ProbeIdentity,
): Promise<ReturnType<typeof idorCandidate> | null> {
  const mine = await tryGet(context, target.url.href, { session: own });
  if (mine === null || !servesContent(mine)) return null;
  const anonymous = await tryGet(context, target.url.href);
  if (anonymous === null || !refusesAnonymous(anonymous)) return null;
  const shape = shapeOf(mine);
  const neighbours = [1, -1, 2, -2]
    .map((delta) => target.id + delta)
    .filter((id) => id >= 0 && ownIds?.has(id) !== true)
    .slice(0, IDOR_MAX_NEIGHBOURS);
  for (const id of neighbours) {
    const url = withId(target, id);
    const other: ProbeResponse | null = await tryGet(context, url.href, { session: own });
    if (other === null || !servesContent(other) || shapeOf(other) !== shape) continue;
    const otherText = other.text();
    // The user's own record under another id is not an IDOR.
    if (who.mentions(otherText)) continue;
    const ownership = ownershipSignal(mine.text(), otherText, who);
    const path = target.template.slice(target.url.origin.length);
    return idorCandidate(
      {
        origin: target.url.origin,
        target: target.template,
        title: 'Records of other users reachable by changing the id',
        hypothesis: ownership
          ? 'The app checks that the user is logged in but not that the requested record belongs to them, so any user can read other users’ records by changing the id (IDOR).'
          : 'The app may not check that the requested record belongs to the user: a neighbouring id the user never reached is served to them. No ownership signal was found, so the record may be shared or public to logged-in users.',
        recommendation:
          'Authorise every record access against the logged-in user on the server (for example, scope the query by owner) and answer 404 for records the user does not own.',
        observations: [
          {
            text: context.redact(
              `GET ${path} (own id) answered status ${String(mine.status)} logged in; anonymously it was refused with status ${String(anonymous.status)}.`,
            ),
            exchanges: [0, 1],
          },
          {
            text: context.redact(
              ownership
                ? `A neighbouring id the user never reached answered status ${String(other.status)} with the same shape and a different owner.`
                : `A neighbouring id the user never reached answered status ${String(other.status)} with the same shape; no ownership signal.`,
            ),
            exchanges: [2],
          },
        ],
        exchanges: [mine.exchange, anonymous.exchange, other.exchange],
      },
      ownership,
    );
  }
  return null;
}

export const idorCheck: ProbeCheck<'idor'> = {
  id: 'idor',
  run: (context) =>
    guarded(context, async (found) => {
      const { surface } = context;
      // Id URLs the user reached, one per template, and every id reached per template.
      const reached = new Map<string, Set<number>>();
      const byTemplate = new Map<string, IdUrl>();
      const candidates: URL[] = [];
      for (const page of surface.pages) {
        const url = URL.parse(page.url);
        if (url !== null) candidates.push(url);
      }
      for (const link of surface.queryLinks) {
        const url = URL.parse(link.url);
        if (url !== null) candidates.push(url);
      }
      for (const origin of surface.origins) {
        for (const route of surface.routes) {
          const url = URL.parse(route, origin);
          if (url !== null) candidates.push(url);
        }
      }
      for (const url of candidates) {
        if (!context.scope.has(url)) continue;
        const target = idUrlOf(url);
        if (target === null) continue;
        const ids = reached.get(target.template) ?? new Set<number>();
        ids.add(target.id);
        reached.set(target.template, ids);
        if (!byTemplate.has(target.template)) byTemplate.set(target.template, target);
      }
      if (byTemplate.size === 0) return notRun('no_targets');
      if (surface.loginSpec === null) return notRun('no_login_page');
      if (!surface.hasCredentials || context.browser === null) return notRun('no_credentials');

      ensureBudget(context);
      const login = await context.browser.login();
      if (!login.ok) return notRun(login.reason);
      const { session, identity } = login;

      const targets = [...byTemplate.values()]
        .filter((target) => target.url.origin === session.origin)
        .slice(0, IDOR_MAX_URLS);
      for (const target of targets) {
        const candidate = await probeTarget(
          context,
          target,
          reached.get(target.template),
          session,
          identity,
        );
        if (candidate !== null) found.push(candidate);
      }
      return undefined;
    }),
};
