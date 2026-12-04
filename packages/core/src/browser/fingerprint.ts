import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Locator } from 'playwright';
import type { Redactor } from '../security/index.js';

// Locator fingerprints (SPEC §5.2, §9.2). When a step with a locator succeeds, the runner records
// what identified the element it resolved: ARIA role and accessible name (from Playwright's own
// ARIA snapshot, so they agree with `getByRole`), `data-testid`, associated label text,
// placeholder, input `type` and `name`, the nearest heading or landmark text, and the tag name.
// Every text is whitespace-collapsed, redacted and capped; fingerprints are used only by self-heal.
//
// Redaction and the cap make a text lossy: different identifiers can share a redaction marker or a
// 120-character prefix. Lossy fields therefore never take part in matching by their display text.
// A field cut only by the cap keeps a digest of its full text in `digests`, so it can still be
// matched exactly; a field the redactor changed is recorded as `null` there and is never matched
// (a secret is never hashed into the store).

/** Longest text kept per field (the DSL's locator text limit). */
export const FINGERPRINT_TEXT_MAX = 120;

const FingerprintText = z.string().max(FINGERPRINT_TEXT_MAX).nullable();

/** Identifier fields that self-heal compares between fingerprints. */
export const IDENTIFIER_FIELDS = [
  'name',
  'testId',
  'label',
  'placeholder',
  'inputName',
  'nearbyText',
] as const;
export type IdentifierField = (typeof IDENTIFIER_FIELDS)[number];

const Digest = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .nullable();

/**
 * Per lossy identifier field: `sha256:<hex>` of the full (normalized) text when only the length
 * cap cut it, `null` when the redactor changed it. Lossless fields have no entry.
 */
const DigestsSchema = z
  .object({
    name: Digest,
    testId: Digest,
    label: Digest,
    placeholder: Digest,
    inputName: Digest,
    nearbyText: Digest,
  })
  .partial();

export const ElementFingerprintSchema = z.object({
  /** ARIA role as Playwright computes it; `null` when the element has none. */
  role: FingerprintText,
  /** Accessible name. */
  name: FingerprintText,
  testId: FingerprintText,
  /** Associated label text (`<label>`, `aria-labelledby` or `aria-label`). */
  label: FingerprintText,
  placeholder: FingerprintText,
  /** `type` of an `<input>` (default `text`); `null` for other elements. */
  inputType: FingerprintText,
  /** `name` attribute of a form control. */
  inputName: FingerprintText,
  /** Nearest preceding heading, or the closest named landmark. */
  nearbyText: FingerprintText,
  tag: z.string().max(40),
  /** Matching keys of lossy identifier fields (absent in fingerprints recorded before them). */
  digests: DigestsSchema.optional(),
});
export type ElementFingerprint = z.infer<typeof ElementFingerprintSchema>;

/** A fingerprint and the index of the step whose element it describes. */
export interface StepFingerprint {
  readonly stepIndex: number;
  readonly fingerprint: ElementFingerprint;
}

/** Parses a persisted fingerprint (for example `locator_fingerprints.fingerprint_json`). */
export function parseFingerprint(value: unknown): ElementFingerprint | null {
  const parsed = ElementFingerprintSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function digestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

/** A display text that may be lossy in a fingerprint recorded before `digests` existed. */
function possiblyLossy(text: string): boolean {
  return text.length >= FINGERPRINT_TEXT_MAX || text.includes('[REDACTED');
}

/**
 * The key `field` of `fingerprint` is matched by: a digest of its full text, or `null` when it is
 * empty or cannot be matched (redacted, or possibly cut in a fingerprint without digests).
 */
export function identifierKey(
  fingerprint: ElementFingerprint,
  field: IdentifierField,
): string | null {
  const digests = fingerprint.digests;
  if (digests !== undefined && field in digests) return digests[field] ?? null;
  const text = normalizeText(fingerprint[field]);
  if (text === null) return null;
  if (digests === undefined && possiblyLossy(text)) return null;
  return digestOf(text);
}

/** Whether `field` holds its full, unredacted text (its display value can stand for it). */
export function isExactIdentifier(
  fingerprint: ElementFingerprint,
  field: IdentifierField,
): boolean {
  const digests = fingerprint.digests;
  if (digests !== undefined) return !(field in digests);
  const text = normalizeText(fingerprint[field]);
  return text !== null && !possiblyLossy(text);
}

/** Whether both fingerprints carry the same full identifier in `field` (never on lossy text). */
export function sameIdentifier(
  a: ElementFingerprint,
  b: ElementFingerprint,
  field: IdentifierField,
): boolean {
  const left = identifierKey(a, field);
  return left !== null && left === identifierKey(b, field);
}

/** Whitespace-collapsed and trimmed; empty becomes `null`. */
export function normalizeText(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed === '' ? null : collapsed;
}

/** `1 - levenshtein / longer length` over the case-folded, normalized texts; 0 when either is empty. */
export function textSimilarity(a: string | null, b: string | null): number {
  const left = normalizeText(a)?.toLowerCase();
  const right = normalizeText(b)?.toLowerCase();
  if (left === undefined || right === undefined) return 0;
  if (left === right) return 1;
  const longer = Math.max(left.length, right.length);
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1);
      current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
    }
    previous = current;
  }
  return 1 - (previous[right.length] ?? longer) / longer;
}

/** Role and accessible name from the first line of an element's ARIA snapshot. */
export function parseAriaLine(snapshot: string): { role: string | null; name: string | null } {
  const line = snapshot.split('\n', 1)[0] ?? '';
  const match = /^- ([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?(?:$|[ :])/.exec(line);
  const role = match?.[1];
  if (match === null || role === undefined || role === 'text') return { role: null, name: null };
  let name: string | null = null;
  if (match[2] !== undefined) {
    try {
      name = String(JSON.parse(match[2]));
    } catch {
      name = match[2].slice(1, -1);
    }
  }
  return { role, name };
}

/** The part of a DOM element the fingerprint reads (core is compiled without the DOM lib). */
interface FingerprintNode {
  readonly tagName: string;
  readonly textContent: string | null;
  readonly labels?: ArrayLike<FingerprintNode> | null;
  readonly ownerDocument: {
    getElementById(id: string): FingerprintNode | null;
    querySelectorAll(selectors: string): ArrayLike<FingerprintNode>;
  };
  getAttribute(name: string): string | null;
  compareDocumentPosition(other: FingerprintNode): number;
  closest(selectors: string): FingerprintNode | null;
}

interface DomTraits {
  readonly tag: string;
  readonly testId: string | null;
  readonly label: string | null;
  readonly placeholder: string | null;
  readonly inputType: string | null;
  readonly inputName: string | null;
  readonly nearbyText: string | null;
}

/** Runs in the page: must not reference anything outside its own body. */
function readTraits(element: FingerprintNode): DomTraits {
  const text = (node: FingerprintNode | null): string =>
    (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const tag = element.tagName.toLowerCase();
  const labels: string[] = [];
  for (const label of Array.from(element.labels ?? [])) labels.push(text(label));
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labels.length === 0 && labelledBy !== null) {
    for (const id of labelledBy.split(/\s+/)) {
      const node = id === '' ? null : element.ownerDocument.getElementById(id);
      if (node !== null) labels.push(text(node));
    }
  }
  const ariaLabel = element.getAttribute('aria-label');
  if (labels.length === 0 && ariaLabel !== null) labels.push(ariaLabel);

  let nearbyText: string | null = null;
  const headings = Array.from(
    element.ownerDocument.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"], legend'),
  );
  for (let index = headings.length - 1; index >= 0; index -= 1) {
    const heading = headings[index];
    // DOCUMENT_POSITION_PRECEDING: the heading comes before the element.
    if (heading !== undefined && (element.compareDocumentPosition(heading) & 2) !== 0) {
      nearbyText = text(heading);
      break;
    }
  }
  if (nearbyText === null || nearbyText === '') {
    const landmark = element.closest(
      'main[aria-label], nav[aria-label], aside[aria-label], form[aria-label], section[aria-label], [role][aria-label]',
    );
    nearbyText = landmark?.getAttribute('aria-label') ?? null;
  }
  const control = tag === 'input' || tag === 'select' || tag === 'textarea';
  return {
    tag,
    testId: element.getAttribute('data-testid'),
    label: labels.length === 0 ? null : labels.join(' '),
    placeholder: element.getAttribute('placeholder'),
    inputType: tag === 'input' ? (element.getAttribute('type') ?? 'text').toLowerCase() : null,
    inputName: control ? element.getAttribute('name') : null,
    nearbyText,
  };
}

interface CleanText {
  /** The display text: redacted as a whole, then capped (SPEC §11.1). */
  readonly text: string | null;
  /** Set when the display text is lossy: the full text's digest, or `null` when redacted. */
  readonly digest?: string | null;
}

function clean(text: string | null, redactor: Redactor): CleanText {
  const normalized = normalizeText(text);
  if (normalized === null) return { text: null };
  const redacted = redactor.redact(normalized);
  const display = normalizeText(redacted.slice(0, FINGERPRINT_TEXT_MAX));
  if (redacted !== normalized) return { text: display, digest: null };
  if (display !== normalized) return { text: display, digest: digestOf(normalized) };
  return { text: display };
}

/**
 * The fingerprint of the single element `element` resolves to, or `null` when it cannot be read
 * within `timeoutMs` (the element went away or the page navigated). Never throws.
 */
export async function captureFingerprint(
  element: Locator,
  redactor: Redactor,
  timeoutMs: number,
): Promise<ElementFingerprint | null> {
  const timeout = Math.max(1, timeoutMs);
  try {
    const [snapshot, traits] = await Promise.all([
      element.ariaSnapshot({ timeout }),
      element.evaluate(readTraits, undefined, { timeout }),
    ]);
    const { role, name } = parseAriaLine(snapshot);
    const fields: Record<IdentifierField, CleanText> = {
      name: clean(name, redactor),
      testId: clean(traits.testId, redactor),
      label: clean(traits.label, redactor),
      placeholder: clean(traits.placeholder, redactor),
      inputName: clean(traits.inputName, redactor),
      nearbyText: clean(traits.nearbyText, redactor),
    };
    const digests: NonNullable<ElementFingerprint['digests']> = {};
    for (const field of IDENTIFIER_FIELDS) {
      const digest = fields[field].digest;
      if (digest !== undefined) digests[field] = digest;
    }
    return {
      role,
      name: fields.name.text,
      testId: fields.testId.text,
      label: fields.label.text,
      placeholder: fields.placeholder.text,
      inputType: clean(traits.inputType, redactor).text,
      inputName: fields.inputName.text,
      nearbyText: fields.nearbyText.text,
      tag: traits.tag.slice(0, 40),
      // Only lossy captures carry digests; without them every field is read as lossless unless
      // its text could be cut or redacted.
      ...(Object.keys(digests).length > 0 ? { digests } : {}),
    };
  } catch {
    return null;
  }
}
