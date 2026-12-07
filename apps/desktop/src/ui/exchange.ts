import type { FindingInfo } from '../engine/history-types';

/**
 * HTTP exchanges of a probe finding (SPEC §9.7; DESIGN.md "HttpExchangeViewer"). The engine
 * stores each exchange redacted as `http_response` evidence owned by the finding (at most three)
 * and the finding's observations cite them by evidence id. The renderer reads them through
 * `engine.evidence.read` and shows every value as text, never as markup.
 */

/** Exchanges a finding may own. */
export const MAX_EXCHANGES = 3;

export interface ProbeExchangeView {
  method: string;
  /** The request URL exactly as recorded (URL-encoded, redacted). */
  url: string;
  /** Null when no response arrived. */
  status: number | null;
  /** Selected response headers, lower-case names, in recorded order. */
  headers: [string, string][];
  /** The start of the response body, redacted. */
  body: string;
  truncated: boolean;
  durationMs: number | null;
  /** The probe that sent it (`x-verdict-probe`), when recorded. */
  probe: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a recorded exchange; null when the text is not one (nothing is guessed). */
export function parseExchange(text: string): ProbeExchangeView | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  const { method, url, status, headers, bodyExcerpt, bodyTruncated, durationMs, probe } = value;
  if (typeof method !== 'string' || typeof url !== 'string') {
    return null;
  }
  if (status !== null && typeof status !== 'number') {
    return null;
  }
  const pairs: [string, string][] = [];
  if (isRecord(headers)) {
    for (const [name, entry] of Object.entries(headers)) {
      if (typeof entry === 'string') {
        pairs.push([name.toLowerCase(), entry]);
      }
    }
  }
  return {
    method,
    url,
    status,
    headers: pairs,
    body: typeof bodyExcerpt === 'string' ? bodyExcerpt : '',
    truncated: bodyTruncated === true,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : null,
    probe: typeof probe === 'string' ? probe : null,
  };
}

/**
 * The evidence ids a finding's observations cite, in order, with the observation that cites
 * each first (its caption). At most `MAX_EXCHANGES`.
 */
export function exchangeRefs(
  info: Pick<FindingInfo, 'observations'> | undefined,
): { evidenceId: string; caption: string }[] {
  const refs: { evidenceId: string; caption: string }[] = [];
  const seen = new Set<string>();
  for (const observation of info?.observations ?? []) {
    for (const evidenceId of observation.evidenceIds) {
      if (!seen.has(evidenceId) && refs.length < MAX_EXCHANGES) {
        seen.add(evidenceId);
        refs.push({ evidenceId, caption: observation.text });
      }
    }
  }
  return refs;
}

/** `/api/orders/1043?x=1`: the path and query exactly as sent. */
export function requestPath(url: string): string {
  if (!URL.canParse(url)) {
    return url;
  }
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

const REASON: Readonly<Record<number, string>> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

/** `200 OK`, or `no response`. */
export function statusLine(status: number | null): string {
  if (status === null) {
    return 'no response';
  }
  const reason = REASON[status];
  return reason === undefined ? String(status) : `${String(status)} ${reason}`;
}

/** Matched body lines per probe rule: the line the check's decision rests on. */
const STACK_LINE =
  /\bat \S+ \(.+:\d+:\d+\)|Traceback \(most recent call last\)|\.java:\d+\)| at .+ in .+:line \d+|node_modules[\\/]/;

export function matchedLine(ruleId: string, line: string): boolean {
  if (ruleId === 'probe.xss.reflected') {
    return line.includes('<vrdct-');
  }
  if (ruleId === 'probe.errors.stack-trace') {
    return STACK_LINE.test(line);
  }
  return false;
}

/** The response header the finding's decision rests on, shown tinted (or `(not sent)`). */
export function decisiveHeader(ruleId: string): string | null {
  switch (ruleId) {
    case 'probe.redirect.open':
      return 'location';
    case 'probe.auth.no-rate-limit':
      return 'retry-after';
    default:
      return null;
  }
}

/** The response's headers with the decisive one listed (as missing when it was not sent). */
export function responseHeaderRows(
  exchange: ProbeExchangeView,
  ruleId: string,
): { name: string; value: string | null; flagged: boolean }[] {
  const decisive = decisiveHeader(ruleId);
  const rows: { name: string; value: string | null; flagged: boolean }[] = exchange.headers.map(
    ([name, value]) => ({ name, value, flagged: name === decisive }),
  );
  if (decisive !== null && !rows.some((row) => row.name === decisive)) {
    rows.push({ name: decisive, value: null, flagged: true });
  }
  return rows;
}

/** The line shown instead of an empty body. */
export function emptyBodyText(exchange: ProbeExchangeView): string {
  const location = exchange.headers.find(([name]) => name === 'location')?.[1];
  if (exchange.status !== null && exchange.status >= 300 && exchange.status < 400) {
    return location?.includes('verdict-probe.invalid') === true
      ? 'No body: a redirect. verdict-probe.invalid was never contacted.'
      : 'No body: a redirect. Its location was read, not followed.';
  }
  return exchange.status === null ? 'No response arrived.' : 'No body was recorded.';
}

const IDOR_RULE = 'probe.idor.id-manipulation';

/**
 * The body lines the viewer may show. ID manipulation evidence shows structure only (SPEC §9.7):
 * the engine stores the neighbour's record as `{note, shape, ownerField, ownership}`, and any other
 * IDOR body (an older engine stored response values) is reduced to its keys here, so another
 * user's values never reach the screen.
 */
export function visibleBodyLines(
  ruleId: string,
  body: string,
): { lines: string[]; withheld: 'none' | 'structure' | 'keys' | 'all' } {
  const lines = body === '' ? [] : body.split('\n');
  if (ruleId !== IDOR_RULE || body === '') {
    return { lines, withheld: 'none' };
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { lines: [], withheld: 'all' };
  }
  if (isRecord(value) && typeof value['note'] === 'string' && typeof value['shape'] === 'string') {
    const proof = [
      `shape: ${value['shape']}`,
      `owner field: ${typeof value['ownerField'] === 'string' ? value['ownerField'] : 'none found'}`,
      `ownership: ${typeof value['ownership'] === 'string' ? value['ownership'] : 'not recorded'}`,
    ];
    return { lines: proof, withheld: 'structure' };
  }
  if (isRecord(value)) {
    return {
      lines: ['{', ...Object.keys(value).map((key) => `  ${JSON.stringify(key)}: …`), '}'],
      withheld: 'keys',
    };
  }
  return { lines: [], withheld: 'all' };
}
