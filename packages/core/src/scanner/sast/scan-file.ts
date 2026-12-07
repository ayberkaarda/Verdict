import { parseSource } from '../../project/ast-helpers.js';
import { MAX_SAST_SECRETS, registerSecret } from '../limits.js';
import {
  MAX_CANDIDATE_OCCURRENCES,
  VERIFY_CONFIDENCE_THRESHOLD,
  type ScanCandidate,
  type ScanLocation,
} from '../types.js';
import { astMatches } from './ast-rules.js';
import {
  RULES,
  isSecretRule,
  type RuleId,
  type RuleMatch,
  type ScanBatchResult,
  type SourceFile,
} from './rules.js';
import { configSecrets, textSecrets } from './secrets.js';

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  aws: 'AWS access key',
  github: 'GitHub token',
  openai: 'OpenAI token',
  anthropic: 'Anthropic token',
  slack: 'Slack token',
  stripe: 'Stripe token',
  google: 'Google API key',
};

function lineStarts(source: string): number[] {
  const starts = [0];
  for (const match of source.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    starts.push(match.index + match[0].length);
  }
  return starts;
}

function locationAt(path: string, offset: number, starts: readonly number[]): ScanLocation {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle;
  }
  return { path, line: low + 1, column: offset - (starts[low] ?? 0) + 1 };
}

function description(match: RuleMatch): string {
  const { ruleId, secret } = match;
  if (secret === undefined) return RULES[ruleId].title;
  const { length, provider } = secret.metadata;
  const label =
    provider === null ? RULES[ruleId].title : (PROVIDER_LABELS[provider] ?? 'Provider token');
  return `${label} (${String(length)} chars)`;
}

function toCandidate(
  path: string,
  occurrences: readonly [RuleMatch, ...RuleMatch[]],
  starts: readonly number[],
): ScanCandidate {
  const [first] = occurrences;
  const rule = RULES[first.ruleId];
  let confidence = 0;
  let severity: ScanCandidate['severity'] = rule.severity;
  for (const match of occurrences) {
    if (match.severity !== undefined) severity = match.severity;
    confidence = Math.max(confidence, match.confidence ?? rule.confidence);
  }
  const kept = occurrences.slice(0, MAX_CANDIDATE_OCCURRENCES);
  const locations = kept.map((match) => locationAt(path, match.offset, starts));
  const base = {
    target: path,
    severity,
    confidence,
    verification: confidence >= VERIFY_CONFIDENCE_THRESHOLD ? 'deterministic' : 'unverified',
    title: rule.title,
    hypothesis: rule.hypothesis,
    recommendation: rule.recommendation,
    observations: kept.map((match, index) => {
      const line = String(locations[index]?.line ?? 1);
      return {
        text: `${description(match)} on line ${line}`,
        evidenceIds: [`source:${path}:${line}`],
      };
    }),
    locations,
  } as const;
  if (!isSecretRule(first.ruleId)) return { ...base, kind: 'sast', ruleId: first.ruleId };
  if (first.secret === undefined) throw new Error(`${first.ruleId} matched without a secret`);
  return { ...base, kind: 'secret', ruleId: first.ruleId, secret: first.secret.metadata };
}

function matchesInFile(file: SourceFile, starts: readonly number[]) {
  const matches = textSecrets(file.content);
  if (file.kind === 'key') return { matches, parsed: true };
  if (file.kind === 'config') {
    return {
      matches: file.test ? matches : matches.concat(configSecrets(file.content)),
      parsed: true,
    };
  }
  const ast = parseSource(file.path, file.content);
  if (ast === undefined) return { matches, parsed: false };
  if (file.test) return { matches, parsed: true };
  try {
    return {
      matches: matches.concat(
        astMatches(ast, ({ loc }) => (starts[loc.start.line - 1] ?? 0) + loc.start.column),
      ),
      parsed: true,
    };
  } catch (error) {
    // An unusually deep expression can exceed the parser visitor's stack.
    if (!(error instanceof RangeError)) throw error;
    return { matches, parsed: false };
  }
}

/** Average characters per line from which a `*.min.js` file counts as a minified bundle. */
const MINIFIED_LINE_CHARS = 200;

/** Whether a file named like a minified bundle really is one (long lines, not hand-written). */
function looksMinified(content: string): boolean {
  const lines = content.split(/\r\n|[\r\n\p{Zl}\p{Zp}]/u).length;
  return content.length / lines >= MINIFIED_LINE_CHARS;
}

export function scanBatch(files: readonly SourceFile[]): ScanBatchResult {
  const candidates: ScanCandidate[] = [];
  const secretValues = new Set<string>();
  let filesScanned = 0;
  let codeFilesScanned = 0;
  let codeFilesSkipped = 0;
  let secretLimitHit = false;
  for (const named of files) {
    // A minified bundle gets the secret rules only, like test code; hand-written code does not
    // escape the rules by its name.
    const file =
      named.minified === true && !named.test && looksMinified(named.content)
        ? { ...named, test: true }
        : named;
    const code = file.kind === 'code' && !file.test;
    if (file.content.includes('\0')) {
      if (code) codeFilesSkipped += 1;
      continue;
    }
    const starts = lineStarts(file.content);
    const { matches, parsed } = matchesInFile(file, starts);
    if (parsed) {
      filesScanned += 1;
      if (code) codeFilesScanned += 1;
    } else if (code) {
      codeFilesSkipped += 1;
    }
    matches.sort((a, b) => a.offset - b.offset);
    const groups = new Map<RuleId, [RuleMatch, ...RuleMatch[]]>();
    for (const match of matches) {
      if (
        match.secret !== undefined &&
        !registerSecret(secretValues, match.secret.value, MAX_SAST_SECRETS)
      ) {
        secretLimitHit = true;
      }
      const group = groups.get(match.ruleId);
      if (group === undefined) groups.set(match.ruleId, [match]);
      else group.push(match);
    }
    for (const group of groups.values()) candidates.push(toCandidate(file.path, group, starts));
  }
  return {
    candidates,
    secretValues: [...secretValues],
    secretLimitHit,
    codeFilesScanned,
    codeFilesSkipped,
    filesScanned,
    filesSkipped: files.length - filesScanned,
  };
}
