// Helpers every probe check shares: how a stop (budget, deadline, cancel) ends a check with what
// it found so far, how a single refused or failed request is skipped, and the target and page
// heuristics several probes need.

import type { ProbeId } from '@verdict/shared';
import {
  ProbeRefusedError,
  type ProbeCandidate,
  type ProbeCheckContext,
  type ProbeCheckOutcome,
  type ProbeCheckNotRunReason,
  type ProbeGetOptions,
  type ProbeResponse,
  type ProbeStopReason,
  type ProbeSurface,
} from '../types.js';

/** Thrown inside a check to end it early with a stop reason. */
export class ProbeStop extends Error {
  override readonly name = 'ProbeStop';
  constructor(readonly reason: ProbeStopReason) {
    super(`probe stopped: ${reason}`);
  }
}

/** `cancelled` when the run was cancelled, otherwise `deadline` (PROBING or run deadline). */
export function abortReason(signal: AbortSignal): 'deadline' | 'cancelled' {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'RunCancelled' ? 'cancelled' : 'deadline';
}

/** The stop reason an error stands for, or null when it is an ordinary failure. */
export function stopReasonOf(error: unknown, signal: AbortSignal): ProbeStopReason | null {
  if (error instanceof ProbeStop) return error.reason;
  if (error instanceof ProbeRefusedError && error.code === 'budget') return 'budget';
  if (signal.aborted) return abortReason(signal);
  return null;
}

/** A `not_run` outcome. */
export function notRun(reason: ProbeCheckNotRunReason): ProbeCheckOutcome {
  return { status: 'not_run', reason, candidates: [] };
}

/**
 * Runs the body of a check: candidates pushed to `found` are kept when a budget, deadline or
 * cancel stop ends it early (`incomplete`); a `not_run` returned by the body is passed through.
 */
export async function guarded<P extends ProbeId>(
  context: ProbeCheckContext<P>,
  body: (found: ProbeCandidate[]) => Promise<ProbeCheckOutcome | undefined>,
): Promise<ProbeCheckOutcome> {
  const found: ProbeCandidate[] = [];
  try {
    if (context.budget.signal.aborted) throw new ProbeStop(abortReason(context.budget.signal));
    const early = await body(found);
    if (early !== undefined) return early;
    return { status: 'completed', candidates: found };
  } catch (error) {
    const reason = stopReasonOf(error, context.budget.signal);
    if (reason === null) throw error;
    return { status: 'incomplete', reason, candidates: found };
  }
}

/**
 * One GET or HEAD. A stop (budget, abort) propagates; a refused target (out of scope, wrong
 * session origin) or a transport failure is logged and gives null, so the check moves on.
 */
export async function tryGet<P extends ProbeId>(
  context: ProbeCheckContext<P>,
  url: string,
  options?: ProbeGetOptions,
): Promise<ProbeResponse | null> {
  if (context.budget.signal.aborted) throw new ProbeStop(abortReason(context.budget.signal));
  if (context.budget.remaining() <= 0) throw new ProbeStop('budget');
  try {
    return await context.http.get(url, options);
  } catch (error) {
    if (stopReasonOf(error, context.budget.signal) !== null) throw error;
    const why =
      error instanceof ProbeRefusedError ? `refused (${error.code})` : 'failed (no response)';
    context.log('info', context.redact(`${context.probe}: request ${why}: ${url}`));
    return null;
  }
}

/** Throws a stop before a browser action when the budget or the time is spent. */
export function ensureBudget<P extends ProbeId>(context: ProbeCheckContext<P>): void {
  if (context.budget.signal.aborted) throw new ProbeStop(abortReason(context.budget.signal));
  if (context.budget.remaining() <= 0) throw new ProbeStop('budget');
}

// ---------------------------------------------------------------------------------------------
// URLs and targets

/** `origin + pathname` of a URL (the unmasked structural target; to-findings masks it). */
export function pathTarget(url: URL): string {
  return url.origin + url.pathname;
}

/** A path for observations: pathname and, when present, the query parameter names. */
export function displayPath(url: URL): string {
  const names = [...new Set([...url.searchParams.keys()])];
  return names.length === 0 ? url.pathname : `${url.pathname}?${names.join('&')}`;
}

/** Input types whose value a GET form sends as free text. */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'textarea']);
const SKIPPED_INPUT_TYPES = new Set([
  'password',
  'file',
  'submit',
  'button',
  'reset',
  'image',
  'checkbox',
  'radio',
]);

/** One query parameter of one URL the parameterised probes may set. */
export interface ParamTarget {
  /** The URL with every other parameter as found (forms: empty values). */
  readonly url: URL;
  readonly param: string;
  /** The parameter comes from a free-text input or a link (not a hidden form field). */
  readonly text: boolean;
}

/**
 * Every (URL, parameter) pair of the surface's same-origin query links and GET forms that are in
 * scope, links first, deduplicated by origin, pathname and parameter.
 */
export function paramTargets(
  surface: ProbeSurface,
  inScope: (url: URL) => boolean,
): readonly ParamTarget[] {
  const out: ParamTarget[] = [];
  const seen = new Set<string>();
  const add = (url: URL, param: string, text: boolean): void => {
    const key = `${url.origin}${url.pathname}\n${param}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url, param, text });
  };
  for (const link of surface.queryLinks) {
    const url = URL.parse(link.url);
    if (url === null || !inScope(url)) continue;
    for (const param of link.params) add(url, param, true);
  }
  for (const form of surface.forms) {
    if (form.method !== 'GET' || form.hasPassword) continue;
    const action = URL.parse(form.action);
    if (action === null || !inScope(action)) continue;
    action.hash = '';
    const fields = form.inputs.filter((field) => !SKIPPED_INPUT_TYPES.has(field.type));
    const base = new URL(action.href);
    base.search = '';
    for (const field of fields) base.searchParams.set(field.name, '');
    for (const field of fields) {
      add(new URL(base.href), field.name, TEXT_INPUT_TYPES.has(field.type));
    }
  }
  return out;
}

/** A copy of `url` with `param` set to `value`. */
export function withParam(url: URL, param: string, value: string): URL {
  const next = new URL(url.href);
  next.searchParams.set(param, value);
  next.hash = '';
  return next;
}

// ---------------------------------------------------------------------------------------------
// Responses

export function isSuccess(status: number | null): boolean {
  return status !== null && status >= 200 && status < 300;
}

export function isRedirect(status: number | null): boolean {
  return status !== null && status >= 300 && status < 400;
}

const PASSWORD_INPUT = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;

/** The page is a login form (it has a password input). */
export function looksLikeLoginPage(text: string): boolean {
  return PASSWORD_INPUT.test(text);
}

/** The anonymous response refuses the page: 401, 403, any redirect, or a login form. */
export function refusesAnonymous(response: ProbeResponse): boolean {
  if (response.status === 401 || response.status === 403) return true;
  if (isRedirect(response.status)) return true;
  return isSuccess(response.status) && looksLikeLoginPage(response.text());
}

/** A served page with content (2xx, not a login form). */
export function servesContent(response: ProbeResponse): boolean {
  return isSuccess(response.status) && !looksLikeLoginPage(response.text());
}

const TITLE = /<title[^>]*>([\s\S]*?)<\/title>/i;

/**
 * The shape of a response for "same kind of page" comparisons: sorted top-level JSON keys, or the
 * HTML title with digits generalised, or the content type alone.
 */
export function shapeOf(response: ProbeResponse): string {
  const type = (response.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const text = response.text();
  if (type.includes('json')) {
    try {
      const value: unknown = JSON.parse(text);
      if (Array.isArray(value)) return 'json:array';
      if (value !== null && typeof value === 'object') {
        return `json:{${Object.keys(value).sort().join(',')}}`;
      }
      return `json:${typeof value}`;
    } catch {
      return `type:${type}`;
    }
  }
  const title = TITLE.exec(text)?.[1]?.replace(/\s+/g, ' ').trim();
  if (title !== undefined && title !== '') return `title:${title.replace(/\d+/g, '#')}`;
  return `type:${type}`;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Lower-case email-like strings of a text. */
export function emailsIn(text: string): ReadonlySet<string> {
  return new Set([...text.matchAll(EMAIL)].map((match) => match[0].toLowerCase()));
}
