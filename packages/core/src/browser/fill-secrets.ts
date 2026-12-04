import type { Redactor, RedactionStream } from '../security/index.js';

// Values typed by `fill` steps into secret fields (SPEC §11.1). A value is treated as secret when
// its target looks like a password or other credential field (by the locator text or by the
// resolved element), or when the run's redactor would change it. Secret values never appear in
// the ActionHistory, an error message or an evidence file: the runner's redactor masks every
// occurrence of them before the run's own redaction is applied.

export const FILL_REDACTION_MARKER = '[REDACTED:fill]';

/**
 * Credential words in a field's label, placeholder, accessible name, test id, `name` or `id`.
 * Linear-time: no nested quantifiers, inputs are at most a few hundred characters.
 */
const SECRET_FIELD_HINT =
  /pass(?:word|wd|code|phrase)|\bpass\b|secret|token|api[\s_-]?key|private[\s_-]?key|\botp\b|one[\s_-]?time|\bpin\b|\bcvc\b|\bcvv\b|security[\s_-]?code|card[\s_-]?number/i;

/** `autocomplete` tokens of credential and payment fields. */
const SECRET_AUTOCOMPLETE = /password|one-time-code|cc-number|cc-csc/i;

export function looksLikeSecretFieldText(text: string): boolean {
  return SECRET_FIELD_HINT.test(text);
}

/** What the runner reads from a resolved `fill` target. */
export interface FieldTraits {
  readonly type: string;
  readonly autocomplete: string;
  readonly name: string;
  readonly id: string;
}

export function looksLikeSecretField(traits: FieldTraits): boolean {
  return (
    traits.type.toLowerCase() === 'password' ||
    SECRET_AUTOCOMPLETE.test(traits.autocomplete) ||
    looksLikeSecretFieldText(traits.name) ||
    looksLikeSecretFieldText(traits.id)
  );
}

/** The secret fill values of one test, and a redactor that masks them. */
export class FillSecrets {
  private readonly values = new Set<string>();
  /** Every masked form of the values. */
  private readonly masked = new Set<string>();
  /** `masked`, longest first, so a form that contains another is masked as a whole. */
  private ordered: string[] = [];

  /** Adds `value` and its URL-encoded forms (a GET form puts it in the query string). */
  add(value: string): void {
    if (value === '' || this.values.has(value)) return;
    this.values.add(value);
    const encoded = encodeURIComponent(value);
    for (const form of [value, encoded, encoded.replaceAll('%20', '+')]) this.masked.add(form);
    this.ordered = [...this.masked].sort((a, b) => b.length - a.length);
  }

  has(value: string): boolean {
    return this.values.has(value);
  }

  mask(text: string): string {
    let result = text;
    for (const value of this.ordered) {
      if (result.includes(value)) result = result.split(value).join(FILL_REDACTION_MARKER);
    }
    return result;
  }

  /**
   * `base`, extended with these values. The set may grow during the test; every later call
   * masks the values known by then. The stream form buffers until `end()`, so a value split
   * across chunks is still masked.
   */
  redactor(base: Redactor): Redactor {
    return {
      redact: (text) => base.redact(this.mask(text)),
      stream: (): RedactionStream => {
        let buffered = '';
        return {
          push: (chunk) => {
            buffered += chunk;
            return '';
          },
          end: () => {
            const text = buffered;
            buffered = '';
            return base.redact(this.mask(text));
          },
        };
      },
    };
  }
}
