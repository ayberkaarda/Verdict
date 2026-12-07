// Builds the redacted source context a verifier prompt shows for one candidate (SPEC §7). Every
// line is redacted before it is cut, the whole block is token-capped and wrapped as untrusted
// data. Secret candidates never read the file: the model sees metadata only.
import { estimateTokens } from '../../ai/calibrator.js';
import type { PathPolicy } from '../../policy/path-policy.js';
import type { Redactor } from '../../security/redactor.js';
import { SECRET_IDENTIFIER } from '../sast/secrets.js';
import {
  isSecretCandidate,
  type ScanCandidate,
  type SecretScanCandidate,
  type VerifyContext,
} from '../types.js';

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

/** A project-derived string as one redacted JSON string: no raw newline can start a new prompt line. */
export function quoted(redactor: Redactor, text: string): string {
  return JSON.stringify(redactor.redact(text));
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_WITHHELD = '[private key line withheld]';

/** Replaces every line of a private-key block (BEGIN through END, or to EOF) in place. */
function withholdPrivateKeys(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (!inside && PEM_BEGIN.test(line)) inside = true;
    if (inside) {
      out.push(KEY_WITHHELD);
      if (PEM_END.test(line)) inside = false;
    } else {
      out.push(line);
    }
  }
  return out;
}

/**
 * Redacts the whole file as one text (so multi-line patterns are caught) with line numbers kept.
 * If masking changed the line count, every line is redacted on its own after private-key blocks
 * were withheld, which keeps the numbering at the cost of some multi-line context.
 */
function redactLines(text: string, redactor: Redactor): string[] {
  const original = withholdPrivateKeys(splitLines(text));
  const whole = splitLines(redactor.redact(original.join('\n')));
  if (whole.length === original.length) return whole;
  return original.map((line) => redactor.redact(line));
}

function wrap(body: string, truncated: boolean): VerifyContext {
  return { text: `${OPEN}\n${body}\n${CLOSE}`, truncated };
}

export function secretMetadata(candidate: SecretScanCandidate, redactor: Redactor): VerifyContext {
  const location = candidate.locations[0];
  const rows: string[] = ['Secret-like literal (the value is withheld).'];
  if (location !== undefined) {
    rows.push(`Position: ${quoted(redactor, location.path)}, line ${String(location.line)}`);
  }
  const secret = candidate.secret;
  rows.push(
    `Assigned to: ${secret.identifier === null ? 'no identifier' : quoted(redactor, secret.identifier)}`,
    `Length: ${String(secret.length)} characters`,
    `Entropy: ${secret.entropy.toFixed(2)} bits per character`,
    `Character classes: ${secret.charClasses.length === 0 ? 'none' : secret.charClasses.join(', ')}`,
    `Provider format: ${secret.provider === null ? 'none recognized' : quoted(redactor, secret.provider)}`,
  );
  return wrap(escapeMarkup(rows.join('\n')), false);
}

/**
 * A quoted literal assigned to a credential-like name (`password: '…'`, `dbPassword = "…"`). An
 * unterminated literal (a clipped line) runs to the end of the line.
 */
const CREDENTIAL_LITERAL =
  /([A-Za-z_$][\w$-]*)(["']?[ \t]*[:=][ \t]*)(["'`])((?:[^\\\r\n]|\\.)*?)(?:\3|$)/g;
const CREDENTIAL_WITHHELD = '[REDACTED:credential]';

/**
 * Masks literals assigned to credential-like names. The run redactor knows only the values it was
 * given and fixed formats, so a short password in source would otherwise reach the provider.
 */
function maskCredentialLiterals(line: string): string {
  return line.replace(
    CREDENTIAL_LITERAL,
    (match: string, name: string, operator: string, quote: string, value: string) =>
      value === '' || !SECRET_IDENTIFIER.test(name)
        ? match
        : `${name}${operator}${quote}${CREDENTIAL_WITHHELD}${quote}`,
  );
}

function clipLine(line: string): string {
  if (line.length <= LINE_CHARS) return maskCredentialLiterals(line);
  return `${maskCredentialLiterals(line.slice(0, LINE_CHARS))} [line truncated]`;
}

/**
 * Splits text into lines; a final line break does not start another line. U+2028 and U+2029 end a
 * line too, as they do for the parser that numbered the candidate's location.
 */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|[\r\n\p{Zl}\p{Zp}]/u);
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
  const lines = redactLines(text, redactor);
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
    `File ${escapeMarkup(quoted(redactor, location.path))}, lines ${String(start)}-${String(end)} (rule fired at line ${String(focus)}):`;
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
