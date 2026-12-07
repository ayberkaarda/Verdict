// Builds the redacted source context a verifier prompt shows for one candidate (SPEC §7). Every
// line is redacted before it is cut, the whole block is token-capped and wrapped as untrusted
// data. Secret candidates never read the file: the model sees metadata only.
import { estimateTokens } from '../../ai/calibrator.js';
import type { PathPolicy } from '../../policy/path-policy.js';
import type { Redactor } from '../../security/redactor.js';
import type { ScanCandidate, VerifyContext } from '../types.js';

/** Lines shown on each side of a candidate's first location. */
export const VERIFY_CONTEXT_LINES = 30;
/** Files larger than this are not read for context. */
export const VERIFY_MAX_FILE_BYTES = 1024 * 1024;
/** Token cap of the context block. */
export const VERIFY_CONTEXT_MAX_TOKENS = 3_000;
/** Characters of one source line the model sees. */
const LINE_CHARS = 400;

const OPEN = '<untrusted_project_content>';
const CLOSE = '</untrusted_project_content>';

/** Same encoding the prompt registry applies, so project text cannot close the wrapper. */
export function escapeMarkup(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function wrap(body: string, truncated: boolean): VerifyContext {
  return { text: `${OPEN}\n${body}\n${CLOSE}`, truncated };
}

export function isSecretCandidate(candidate: ScanCandidate): boolean {
  return candidate.secret !== undefined || candidate.ruleId.startsWith('secrets.');
}

export function secretMetadata(candidate: ScanCandidate, redactor: Redactor): VerifyContext {
  const location = candidate.locations[0];
  const rows: string[] = ['Secret-like literal (the value is withheld).'];
  if (location !== undefined) {
    rows.push(`Position: ${redactor.redact(location.path)}:${String(location.line)}`);
  }
  const secret = candidate.secret;
  if (secret !== undefined) {
    rows.push(
      `Assigned to: ${secret.identifier === null ? 'no identifier' : redactor.redact(secret.identifier)}`,
      `Length: ${String(secret.length)} characters`,
      `Entropy: ${secret.entropy.toFixed(2)} bits per character`,
      `Character classes: ${secret.charClasses.length === 0 ? 'none' : secret.charClasses.join(', ')}`,
      `Provider format: ${secret.provider === null ? 'none recognized' : redactor.redact(secret.provider)}`,
    );
  }
  return wrap(escapeMarkup(rows.join('\n')), false);
}

function clipLine(line: string): string {
  return line.length <= LINE_CHARS ? line : `${line.slice(0, LINE_CHARS)} [line truncated]`;
}

/** Splits text into lines; a final line break does not start another line. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Builds the redacted, token-capped context the verifier prompt shows for `candidate`. */
export async function buildVerifyContext(
  paths: PathPolicy,
  redactor: Redactor,
  candidate: ScanCandidate,
): Promise<VerifyContext> {
  if (isSecretCandidate(candidate)) return secretMetadata(candidate, redactor);
  const location = candidate.locations[0];
  if (location === undefined) {
    return wrap('No source location: the rule did not fire on project source.', false);
  }
  let text: string;
  try {
    text = await paths.readFile(location.path, { maxBytes: VERIFY_MAX_FILE_BYTES });
  } catch {
    return wrap('The source file could not be read.', false);
  }
  // Redact line by line first, so a cut can never reveal part of a literal; then the shown window
  // once more as a block, which also masks multi-line forms (private keys).
  const lines = splitLines(text).map((line) => redactor.redact(line));
  const focus = Math.min(Math.max(location.line, 1), Math.max(lines.length, 1));
  let from = Math.max(1, focus - VERIFY_CONTEXT_LINES);
  let to = Math.min(lines.length, focus + VERIFY_CONTEXT_LINES);
  const render = (start: number, end: number): string => {
    const shown = lines.slice(start - 1, end).map((line, index) => {
      return `${String(start + index)}| ${clipLine(line)}`;
    });
    return escapeMarkup(redactor.redact(shown.join('\n')));
  };
  const header = (start: number, end: number): string =>
    `File ${escapeMarkup(redactor.redact(location.path))}, lines ${String(start)}-${String(end)} (rule fired at line ${String(focus)}):`;
  let truncated = false;
  let body = `${header(from, to)}\n${render(from, to)}`;
  // Drop the line farthest from the focus until the block fits the token cap.
  while (estimateTokens(body) > VERIFY_CONTEXT_MAX_TOKENS && from < to) {
    truncated = true;
    if (focus - from >= to - focus) from += 1;
    else to -= 1;
    body = `${header(from, to)}\n${render(from, to)}`;
  }
  return wrap(body, truncated);
}
