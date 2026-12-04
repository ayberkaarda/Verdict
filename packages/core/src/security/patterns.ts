import { Buffer } from 'node:buffer';

export interface Match {
  start: number;
  maskFrom: number;
  end: number;
  kind: string;
}

interface Part {
  full: string;
  prefixes: string[];
  width: number;
}

interface Rule {
  kind: string;
  full: RegExp;
  partial: RegExp;
  width: number;
  accepts?: (value: string) => boolean;
}

function literal(value: string): Part {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    full: escape(value),
    prefixes: Array.from({ length: value.length }, (_, length) => escape(value.slice(0, length))),
    width: value.length,
  };
}

function repeat(unit: string, min: number, max: number, incompleteUnit = '', width = max): Part {
  return {
    full: `${unit}{${String(min)},${String(max)}}`,
    prefixes: max > 0 ? [`${unit}{0,${String(max - 1)}}${incompleteUnit}`] : [],
    width,
  };
}

function sequence(parts: Part[]): Part {
  let full = '';
  const prefixes: string[] = [];
  let width = 0;
  for (const part of parts) {
    for (const prefix of part.prefixes) prefixes.push(full + prefix);
    full += part.full;
    width += part.width;
  }
  return { full, prefixes, width };
}

function choice(parts: Part[]): Part {
  return {
    full: `(?:${parts.map((part) => part.full).join('|')})`,
    prefixes: [...new Set(parts.flatMap((part) => part.prefixes))],
    width: Math.max(...parts.map((part) => part.width)),
  };
}

function alternatives(values: string[]): Part {
  return choice(values.map(literal));
}

function makeRule(
  kind: string,
  boundary: string,
  context: Part[],
  value: Part[],
  suffix: Part[] = [],
  options: { flags?: string; after?: string; accepts?: (value: string) => boolean } = {},
): Rule {
  const { flags = '', after = '', accepts } = options;
  const leading = sequence(context);
  const secret = sequence(value);
  const trailing = sequence(suffix);
  const entire = sequence([leading, secret, trailing]);
  // A complete token at EOF may still be invalidated by its right boundary on the next push.
  const prefixes = after ? [...entire.prefixes, entire.full] : entire.prefixes;
  return {
    kind,
    full: new RegExp(
      `${boundary}(${leading.full})${secret.full}(?=${trailing.full})${after}`,
      `g${flags}`,
    ),
    partial: new RegExp(
      `${boundary}(?:${prefixes.filter(Boolean).join('|')})(?![\\s\\S])`,
      `g${flags}`,
    ),
    width: entire.width,
    ...(accepts === undefined ? {} : { accepts }),
  };
}

const WORD_START = '(?<![A-Za-z0-9_])';
const TOKEN_START = '(?<![-A-Za-z0-9_])';
const TOKEN_CHARS = '[-A-Za-z0-9_]';
const HORIZONTAL_SPACE = repeat('[\\t ]', 0, 32);

function provider(kind: string, prefixes: string[], min: number, max: number): Rule {
  return makeRule(kind, WORD_START, [], [alternatives(prefixes), repeat(TOKEN_CHARS, min, max)]);
}

const KEYS = ['api_key', 'apikey', 'password', 'secret', 'token', 'access_token'];
const FIELD = choice([
  sequence([alternatives(KEYS), HORIZONTAL_SPACE, literal('=')]),
  sequence([
    alternatives(KEYS.flatMap((key) => [`"${key}"`, `'${key}'`])),
    HORIZONTAL_SPACE,
    alternatives([':', '=']),
  ]),
]);

function quotedValue(quote: string): Rule {
  // The two branches consume disjoint first characters, even for an unterminated value.
  const unit = String.raw`(?:[^${quote}\\\r\n]|\\[^\r\n])`;
  return makeRule(
    'key-value',
    WORD_START,
    [FIELD, HORIZONTAL_SPACE, literal(quote)],
    [repeat(unit, 1, 1024, String.raw`(?:\\|)`, 2048)],
    [],
    {
      flags: 'i',
      accepts: (value) => !/^\[REDACTED:[a-z-]{1,24}\]$/.test(value),
    },
  );
}

const JWT_HEADER: Part = {
  // A JSON object starts with "{" or JSON whitespace. Filter by its first encoded byte.
  full: '(?:e[w-z0-9_-]|I[A-P]|C[Q-Za-v]|D[Q-Za-f])',
  prefixes: ['[eICD]'],
  width: 2,
};
const JWT_SEGMENT = repeat(TOKEN_CHARS, 2, 2048);
const JWT_DOT = literal('.');
const BEARER = [literal('Bearer'), repeat('[\\t ]', 1, 32)];
const BEARER_CHARS = '[-A-Za-z0-9._~+/=]';

function jwt(parts: Part[]): Rule {
  const token = [JWT_HEADER, repeat(TOKEN_CHARS, 1, 1022), ...parts];
  return makeRule('jwt', TOKEN_START, [], token, [], {
    accepts: (value) => {
      const header = Buffer.from(value.slice(0, value.indexOf('.')), 'base64url').toString().trim();
      return header.startsWith('{') && header.endsWith('}');
    },
  });
}

const RULES = [
  provider('anthropic', ['sk-ant-'], 8, 512),
  provider('openai', ['sk-'], 8, 512),
  provider('github', ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'], 8, 255),
  makeRule('aws', WORD_START, [], [literal('AKIA'), repeat('[A-Z0-9]', 16, 16)], [], {
    after: '(?![A-Za-z0-9_])',
  }),
  provider('slack', ['xoxa-', 'xoxb-', 'xoxp-'], 8, 255),
  makeRule('google', WORD_START, [], [literal('AIza'), repeat(TOKEN_CHARS, 35, 35)], [], {
    after: `(?!${TOKEN_CHARS})`,
  }),
  jwt([
    JWT_DOT,
    choice([
      sequence([
        repeat(TOKEN_CHARS, 0, 2048),
        JWT_DOT,
        JWT_SEGMENT,
        JWT_DOT,
        JWT_SEGMENT,
        JWT_DOT,
        JWT_SEGMENT,
      ]),
      sequence([JWT_SEGMENT, JWT_DOT, repeat(TOKEN_CHARS, 0, 2048)]),
    ]),
  ]),
  makeRule(
    'uri',
    '(?<![-A-Za-z0-9+._])',
    [repeat('[A-Za-z]', 1, 1), repeat('[-A-Za-z0-9+.]', 0, 31), literal('://')],
    [
      repeat("[-A-Za-z0-9._~%!$&'()*+,;=]", 0, 256),
      literal(':'),
      repeat("[-A-Za-z0-9._~%!$&'()*+,;=:]", 1, 1024),
    ],
    [literal('@')],
  ),
  makeRule(
    'bearer',
    WORD_START,
    [
      alternatives(['Authorization', '"Authorization"', "'Authorization'"]),
      HORIZONTAL_SPACE,
      literal(':'),
      HORIZONTAL_SPACE,
      alternatives(['', '"', "'"]),
      ...BEARER,
    ],
    [repeat(BEARER_CHARS, 1, 4096)],
    [],
    { flags: 'i' },
  ),
  makeRule('bearer', WORD_START, BEARER, [repeat(BEARER_CHARS, 8, 4096)], [], { flags: 'i' }),
  quotedValue('"'),
  quotedValue("'"),
  makeRule(
    'key-value',
    WORD_START,
    [FIELD, HORIZONTAL_SPACE],
    [repeat(String.raw`[^\s"'\x60,;{}\[\]<>\\]`, 1, 1024)],
    [],
    { flags: 'i' },
  ),
];

export function findPatternMatches(
  text: string,
  from: number,
  final: boolean,
  pemMatches: Match[],
  sources: Match[][],
): number {
  let cut = text.length;
  for (const rule of RULES) {
    const matches: Match[] = [];
    rule.full.lastIndex = from;
    let result: RegExpExecArray | null;
    while ((result = rule.full.exec(text))) {
      const contextLength = result[1]?.length ?? 0;
      if (rule.accepts && !rule.accepts(result[0].slice(contextLength))) continue;
      matches.push({
        start: result.index,
        maskFrom: result.index + contextLength,
        end: rule.full.lastIndex,
        kind: rule.kind,
      });
    }
    if (matches.length) sources.push(matches);

    if (!final) {
      rule.partial.lastIndex = Math.max(from, text.length - rule.width);
      let pending: RegExpExecArray | null;
      while ((pending = rule.partial.exec(text))) {
        const start = pending.index;
        const pem = pemMatches.findLast((match) => match.start <= start);
        if (pem && start < pem.end) {
          rule.partial.lastIndex = pem.end;
          continue;
        }
        cut = Math.min(cut, start);
        break;
      }
    }
  }
  return cut;
}

export const PEM_CAP = 16 * 1024;
const PEM_BEGIN = '-----BEGIN ';
const PEM_TITLE = choice([
  sequence([repeat('[A-Z0-9]', 1, 1), repeat('[-A-Z0-9 ]', 0, 63), literal(' PRIVATE KEY')]),
  literal('PRIVATE KEY'),
]);
const PEM_HEADER = sequence([literal(PEM_BEGIN), PEM_TITLE, literal('-----')]);
const PEM_FULL = new RegExp(`${PEM_BEGIN}(${PEM_TITLE.full})-----`, 'g');
const PEM_PARTIAL = new RegExp(
  `(?:${PEM_HEADER.prefixes.filter(Boolean).join('|')})(?![\\s\\S])`,
  'g',
);

export interface OpenPem {
  footer: string;
  bytes: number;
}

function pemLimit(text: string): number {
  let bytes = 0;
  let index = 0;
  while (bytes < PEM_CAP && index < text.length) {
    const point = text.codePointAt(index) ?? 0;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes > PEM_CAP) break;
    index += point > 0xffff ? 2 : 1;
  }
  return index;
}

export function findPemMatches(
  text: string,
  from: number,
  final: boolean,
  matches: Match[],
): { cut: number; open?: OpenPem } {
  let lastEnd = from;
  PEM_FULL.lastIndex = from;
  let header: RegExpExecArray | null;
  while ((header = PEM_FULL.exec(text))) {
    const start = header.index;
    const footer = `-----END ${header[1] ?? ''}-----`;
    const window = text.slice(start, start + PEM_CAP);
    const footerStart = window.indexOf(footer, header[0].length);
    const footerEnd = footerStart + footer.length;
    let end: number;
    if (footerStart >= 0 && Buffer.byteLength(window.slice(0, footerEnd)) <= PEM_CAP) {
      end = start + footerEnd;
    } else {
      const bytes = Buffer.byteLength(window);
      const last = window.charCodeAt(window.length - 1);
      const splitSurrogate =
        start + window.length === text.length && last >= 0xd800 && last <= 0xdbff;
      if (!final && (bytes < PEM_CAP || (splitSurrogate && bytes - 3 < PEM_CAP))) {
        return { cut: start, open: { footer, bytes } };
      }
      end = start + (bytes <= PEM_CAP ? window.length : pemLimit(window));
    }
    matches.push({ start, maskFrom: start, end, kind: 'pem' });
    PEM_FULL.lastIndex = end;
    lastEnd = end;
  }
  if (final) return { cut: text.length };
  PEM_PARTIAL.lastIndex = Math.max(lastEnd, text.length - PEM_HEADER.width);
  return { cut: PEM_PARTIAL.exec(text)?.index ?? text.length };
}
