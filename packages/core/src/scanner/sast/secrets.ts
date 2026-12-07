import type { SecretMetadata } from '../types.js';
import type { RuleMatch } from './rules.js';

const PROVIDERS = [
  { name: 'aws', pattern: /(?<!\w)AKIA[0-9A-Z]{16}(?!\w)/g },
  { name: 'github', pattern: /(?<!\w)gh[pousr]_[A-Za-z0-9]{36}(?!\w)/g },
  { name: 'openai', pattern: /(?<!\w)sk-(?!ant-)[A-Za-z0-9_-]{20,}/g },
  { name: 'anthropic', pattern: /(?<!\w)sk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'slack', pattern: /(?<!\w)xox[abp]-[A-Za-z0-9-]{10,}/g },
  { name: 'stripe', pattern: /(?<!\w)[sr]k_live_[A-Za-z0-9]{16,}/g },
  { name: 'google', pattern: /(?<!\w)AIza[0-9A-Za-z_-]{35}(?![\w-])/g },
] as const;
const TOKEN_PLACEHOLDER = /example|xxxx/i;
export const SECRET_IDENTIFIER = /secret|token|api[_-]?key|passw(or)?d|private[_-]?key/i;
const LITERAL_PLACEHOLDER =
  /^(?:<[^>]*>|\$\{[^}]*\}|\$[A-Za-z_]\w*|(?:your|insert|replace|placeholder|dummy|sample|changeme|change[-_ ]me)(?:[-_ ].*)?)$/i;
const PEM_MARKER =
  /-----(BEGIN|END) ((?:(?:RSA|EC|OPENSSH|DSA|PGP|ENCRYPTED) )?PRIVATE KEY(?: BLOCK)?)-----/g;

function describe(
  value: string,
  identifier: string | null,
  provider: string | null,
): SecretMetadata {
  const frequencies = new Map<string, number>();
  let length = 0;
  for (const character of value) {
    frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
    length += 1;
  }
  let entropy = 0;
  for (const frequency of frequencies.values()) {
    const probability = frequency / length;
    entropy -= probability * Math.log2(probability);
  }
  const charClasses: SecretMetadata['charClasses'][number][] = [];
  if (/\p{Ll}/u.test(value)) charClasses.push('lower');
  if (/\p{Lu}/u.test(value)) charClasses.push('upper');
  if (/\p{Nd}/u.test(value)) charClasses.push('digit');
  if (/[^\p{Ll}\p{Lu}\p{Nd}\s]/u.test(value)) charClasses.push('symbol');
  const safeIdentifier =
    identifier !== null &&
    /^[A-Za-z_$][\w$.-]{0,79}$/.test(identifier) &&
    !identifier.includes(value) &&
    !PROVIDERS.some(({ pattern }) => identifier.search(pattern) !== -1)
      ? identifier
      : null;
  return { identifier: safeIdentifier, length, entropy, charClasses, provider };
}

function precedingIdentifier(source: string, offset: number): string | null {
  const before = source.slice(Math.max(0, offset - 256), offset);
  const assignment = /(?:^|[^\w$.-])["']?([A-Za-z_$][\w$.-]*)["']?[ \t]*[:=][ \t]*["'`]?$/.exec(
    before,
  );
  return assignment?.[1] ?? null;
}

export function credentialLiteral(
  value: string,
  identifier: string,
  offset: number,
): RuleMatch | undefined {
  if (
    value.length < 16 ||
    !SECRET_IDENTIFIER.test(identifier) ||
    TOKEN_PLACEHOLDER.test(value) ||
    LITERAL_PLACEHOLDER.test(value.trim()) ||
    PROVIDERS.some(({ pattern }) => value.search(pattern) !== -1) ||
    value.search(PEM_MARKER) !== -1
  ) {
    return undefined;
  }
  const metadata = describe(value, identifier, null);
  if (metadata.length < 16 || metadata.entropy < 3.5 || metadata.charClasses.length < 2) {
    return undefined;
  }
  return { ruleId: 'secrets.high-entropy-literal', offset, secret: { value, metadata } };
}

function privateKeys(source: string): RuleMatch[] {
  const result: RuleMatch[] = [];
  let open: { offset: number; label: string; end: number } | undefined;
  const report = (start: number, end: number): void => {
    const value = source.slice(start, end);
    result.push({
      ruleId: 'secrets.private-key',
      offset: start,
      secret: { value, metadata: describe(value, precedingIdentifier(source, start), null) },
    });
  };
  for (const match of source.matchAll(PEM_MARKER)) {
    const [marker, direction, label] = match;
    if (label === undefined) continue;
    if (direction === 'BEGIN') {
      if (open !== undefined) report(open.offset, open.end);
      open = { offset: match.index, end: match.index + marker.length, label };
    } else if (open?.label === label) {
      report(open.offset, match.index + marker.length);
      open = undefined;
    }
  }
  if (open !== undefined) report(open.offset, open.end);
  return result;
}

export function textSecrets(source: string): RuleMatch[] {
  const result = privateKeys(source);
  for (const { name, pattern } of PROVIDERS) {
    for (const match of source.matchAll(pattern)) {
      const [value] = match;
      if (TOKEN_PLACEHOLDER.test(value)) continue;
      result.push({
        ruleId: 'secrets.provider-token',
        offset: match.index,
        secret: {
          value,
          metadata: describe(value, precedingIdentifier(source, match.index), name),
        },
      });
    }
  }
  return result;
}

// These config formats use key/value lines. Quoted JSON fields can also be inline. A bare value
// ends at whitespace (so a trailing ` # comment` is left out) but may contain `#` itself.
const CONFIG_FIELD =
  /(?:^[ \t]*(?:(?:ENV|ARG)[ \t]+)?([A-Za-z_$][\w$.-]*)|["']([A-Za-z_$][\w$.-]*)["'])[ \t]*[:=][ \t]*("(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|[^\s"',#{}[\]][^\s,{}[\]]*)/gm;

export function configSecrets(source: string): RuleMatch[] {
  const result: RuleMatch[] = [];
  for (const match of source.matchAll(CONFIG_FIELD)) {
    const [field, bareKey, quotedKey, rawValue] = match;
    const identifier = bareKey ?? quotedKey;
    if (identifier === undefined || rawValue === undefined) continue;
    const quoted = rawValue.startsWith('"') || rawValue.startsWith("'");
    const value = quoted ? rawValue.slice(1, -1) : rawValue;
    const offset = match.index + field.length - rawValue.length + Number(quoted);
    const secret = credentialLiteral(value, identifier, offset);
    if (secret !== undefined) result.push(secret);
  }
  return result;
}
