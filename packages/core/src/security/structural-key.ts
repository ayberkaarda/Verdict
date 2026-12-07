// Structural keys (finding targets, SPEC §6) are compared, deduplicated and scored, so they cannot
// go through ordinary value redaction: two different paths that both hold a secret would become
// the same `[REDACTED:…]` text. Here each path segment that holds a value the redactor knows is
// replaced by a keyed token of that segment instead, which hides the secret and keeps distinct
// keys distinct. The key is random per process, so a token reveals nothing about the segment.

import { createHmac, randomBytes } from 'node:crypto';
import type { Redactor } from './redactor.js';

const TOKEN_KEY = randomBytes(32);

function token(text: string): string {
  return `[REDACTED:${createHmac('sha256', TOKEN_KEY).update(text).digest('hex').slice(0, 16)}]`;
}

/** Whether the text, as written or percent-decoded, contains a value the redactor masks. */
function hidesSecret(text: string, redactor: Redactor): boolean {
  if (redactor.redact(text) !== text) return true;
  try {
    const decoded = decodeURIComponent(text);
    return decoded !== text && redactor.redact(decoded) !== decoded;
  } catch {
    return false;
  }
}

/**
 * Masks every part of `path` (split at `separators`, a regex with one capture group) that holds a
 * secret, also when the secret is only part of it; a secret spanning parts masks the whole path.
 */
export function maskStructuralPath(path: string, separators: RegExp, redactor: Redactor): string {
  const masked = path
    .split(separators)
    .map((part, index) => (index % 2 === 1 || !hidesSecret(part, redactor) ? part : token(part)))
    .join('');
  return hidesSecret(masked, redactor) ? token(path) : masked;
}

/**
 * `origin + pathname` of an http(s) URL of the run's own app with masked path segments; query and
 * fragment are dropped. The origin is kept: it is the app the run tests, and `.env` entries such
 * as `APP_URL` hold it without making it a secret. `null` for anything else.
 */
export function structuralUrl(input: string, redactor: Redactor): string | null {
  const url = URL.parse(input);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null;
  return url.origin + maskStructuralPath(url.pathname, /(\/)/, redactor);
}
