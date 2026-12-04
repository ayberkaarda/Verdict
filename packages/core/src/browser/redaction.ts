import type { Redactor } from '../security/index.js';

// Redaction helpers of the browser stage (SPEC §11.1). Two rules hold everywhere:
// - a text is redacted as a whole before it is capped for display or storage, so a secret that
//   crosses the cap never leaves a recognisable prefix behind;
// - the records of one logical output source (the console stream, the page-error stream) are
//   redacted as one stream, so a secret split across two messages is still recognised.

/** Display and storage cap of a URL (the same as the network policy's log cap). */
export const MAX_URL_LENGTH = 2048;

/**
 * Raw texts are kept up to this length before redaction. Far above every display cap, so a
 * secret cut at this point cannot surface in the capped, redacted text.
 */
export const RAW_TEXT_LIMIT = 1_000_000;

const MARKER = /\[REDACTED:[^\]\s]*\]/g;

export function cap(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** Bounds a raw text before it is kept in memory for later redaction. */
export function rawText(text: string): string {
  return cap(text, RAW_TEXT_LIMIT);
}

/** Redacts the whole text, then caps it. */
export function redactCapped(text: string, redactor: Redactor, max: number): string {
  return cap(redactor.redact(rawText(text)), max);
}

/** Removes URL credentials, redacts the complete URL, then applies the display cap. */
export function logUrl(input: string, redactor: Redactor, max = MAX_URL_LENGTH): string {
  let text = input;
  if (URL.canParse(input)) {
    const url = new URL(input);
    url.username = '';
    url.password = '';
    text = url.href;
  }
  return redactCapped(text, redactor, max);
}

interface Piece {
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly outStart: number;
  readonly outEnd: number;
  /** Copied unchanged from the raw text; otherwise a redaction marker. */
  readonly verbatim: boolean;
}

/**
 * Redacts `texts` as one logical stream and returns one redacted text per input. The texts are
 * redacted joined, so a secret split across neighbouring entries is masked; the output is then
 * cut back at the entry boundaries. A marker whose secret spans a boundary goes to the entry in
 * which the secret starts. Every returned text is a slice of the redacted whole, so no slice
 * (nor any concatenation of neighbouring slices) can contain a secret.
 */
export function redactSequence(texts: readonly string[], redactor: Redactor): string[] {
  if (texts.length === 0) return [];
  if (texts.length === 1) return [redactor.redact(texts[0] ?? '')];
  const joined = texts.join('');
  const redacted = redactor.redact(joined);
  const pieces = align(joined, redacted);
  const result: string[] = [];
  let rawBoundary = 0;
  let outStart = 0;
  for (const text of texts) {
    rawBoundary += text.length;
    const outEnd = Math.max(
      outStart,
      toOutput(pieces, rawBoundary, joined.length, redacted.length),
    );
    result.push(redacted.slice(outStart, outEnd));
    outStart = outEnd;
  }
  // Anything after the last boundary (there is none unless alignment drifted) stays with the last.
  if (outStart < redacted.length) {
    const lastIndex = result.length - 1;
    result[lastIndex] = `${result[lastIndex] ?? ''}${redacted.slice(outStart)}`;
  }
  return result;
}

/** Splits the redacted text into verbatim runs and markers and locates each run in `raw`. */
function align(raw: string, redacted: string): Piece[] {
  const pieces: Piece[] = [];
  let rawPos = 0;
  let outPos = 0;
  let afterMarker = false;
  const tokens: { text: string; marker: boolean }[] = [];
  let last = 0;
  for (const match of redacted.matchAll(MARKER)) {
    if (match.index > last) tokens.push({ text: redacted.slice(last, match.index), marker: false });
    tokens.push({ text: match[0], marker: true });
    last = match.index + match[0].length;
  }
  if (last < redacted.length) tokens.push({ text: redacted.slice(last), marker: false });

  for (const [index, token] of tokens.entries()) {
    if (token.marker) {
      afterMarker = true;
      // The masked span ends where the next verbatim run starts; resolved below.
      pieces.push({
        rawStart: rawPos,
        rawEnd: rawPos,
        outStart: outPos,
        outEnd: outPos + token.text.length,
        verbatim: false,
      });
      outPos += token.text.length;
      continue;
    }
    let start = rawPos;
    if (afterMarker) {
      const isLast = index === tokens.length - 1;
      const found = isLast ? raw.length - token.text.length : raw.indexOf(token.text, rawPos + 1);
      start = found >= rawPos ? found : rawPos;
    }
    closeMarker(pieces, start);
    pieces.push({
      rawStart: start,
      rawEnd: start + token.text.length,
      outStart: outPos,
      outEnd: outPos + token.text.length,
      verbatim: true,
    });
    rawPos = start + token.text.length;
    outPos += token.text.length;
    afterMarker = false;
  }
  closeMarker(pieces, raw.length);
  return pieces;
}

/** Extends the trailing markers up to `rawEnd`, the start of the next verbatim run. */
function closeMarker(pieces: Piece[], rawEnd: number): void {
  for (let i = pieces.length - 1; i >= 0; i -= 1) {
    const piece = pieces[i];
    if (piece === undefined || piece.verbatim) break;
    pieces[i] = { ...piece, rawEnd: Math.max(piece.rawStart, rawEnd) };
    // Consecutive markers share the span; only the last one is extended.
    break;
  }
}

/** Output offset of the raw position `boundary`. Inside a masked span: after its marker. */
function toOutput(
  pieces: readonly Piece[],
  boundary: number,
  rawLength: number,
  outLength: number,
): number {
  if (boundary >= rawLength) return outLength;
  for (const piece of pieces) {
    if (boundary <= piece.rawStart) return piece.outStart;
    if (boundary < piece.rawEnd) {
      return piece.verbatim ? piece.outStart + (boundary - piece.rawStart) : piece.outEnd;
    }
  }
  return outLength;
}
