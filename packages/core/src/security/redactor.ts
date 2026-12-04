import { Buffer } from 'node:buffer';
import { DynamicSecrets } from './dynamic.js';
import {
  findPatternMatches,
  findPemMatches,
  PEM_CAP,
  type Match,
  type OpenPem,
} from './patterns.js';

export interface Redactor {
  redact(text: string): string;
  stream(): RedactionStream;
}

export interface RedactionStream {
  /** Emits the safe prefix and keeps any trailing potential match for the next chunk. */
  push(chunk: string): string;
  /** Flushes the remaining text. An open private key is masked through EOF. */
  end(): string;
}

/** Each matcher supplies an ordered list. There are a fixed number of matchers. */
function mergeMatches(sources: Match[][], by: 'start' | 'maskFrom'): Match[] {
  let merged: Match[] = [];
  for (const source of sources) {
    if (!source.length) continue;
    if (!merged.length) {
      merged = source;
      continue;
    }
    const next: Match[] = [];
    let left = 0;
    let right = 0;
    let a = merged[left];
    let b = source[right];
    while (a && b) {
      if (a[by] <= b[by]) {
        next.push(a);
        a = merged[++left];
      } else {
        next.push(b);
        b = source[++right];
      }
    }
    for (; left < merged.length; left++) {
      const match = merged[left];
      if (match) next.push(match);
    }
    for (; right < source.length; right++) {
      const match = source[right];
      if (match) next.push(match);
    }
    merged = next;
  }
  return merged;
}

function render(text: string, from: number, cut: number, matches: Match[]): string {
  let output = '';
  let cursor = from;
  let active: Match | undefined;

  for (const match of matches) {
    if (match.maskFrom >= cut) break;
    if (active && match.maskFrom < active.end) {
      if (match.maskFrom === active.maskFrom && match.start < active.start) {
        active = { ...match, end: Math.max(active.end, match.end) };
      } else if (match.end > active.end) {
        active = { ...active, end: match.end };
      }
      continue;
    }
    if (active) {
      output += text.slice(cursor, active.maskFrom) + `[REDACTED:${active.kind}]`;
      cursor = active.end;
    }
    active = match;
  }
  if (active) {
    output += text.slice(cursor, active.maskFrom) + `[REDACTED:${active.kind}]`;
    cursor = active.end;
  }
  return output + text.slice(cursor, cut);
}

function scan(
  text: string,
  from: number,
  final: boolean,
  dynamic: DynamicSecrets,
): { cut: number; output: string; open?: OpenPem } {
  const pemMatches: Match[] = [];
  const sources = [pemMatches];
  const pem = findPemMatches(text, from, final, pemMatches);
  const builtinCut = findPatternMatches(text, from, final, pemMatches, sources);
  const dynamicCut = dynamic.find(text, from, final, sources);
  let cut = Math.min(pem.cut, builtinCut, dynamicCut);

  if (cut < text.length) {
    // A match can start before a pending candidate. Keep its context with it so it can be
    // recognized again. Walk backwards to account for matches that overlap that context.
    for (const match of mergeMatches(sources, 'start').toReversed()) {
      if (match.start < cut && match.end > cut) cut = match.start;
    }
  }

  const output = render(text, from, cut, mergeMatches(sources, 'maskFrom'));
  return { ...pem, cut, output };
}

class Stream implements RedactionStream {
  private previous = '';
  private pending = '';
  private openPem: OpenPem | undefined;

  constructor(private readonly dynamic: DynamicSecrets) {}

  push(chunk: string): string {
    if (!chunk.length) return '';
    const open = this.openPem;
    const tail = open ? this.pending.slice(1 - open.footer.length) : '';
    this.pending += chunk;

    if (open) {
      open.bytes += Buffer.byteLength(chunk);
      const last = tail.charCodeAt(tail.length - 1);
      const first = chunk.charCodeAt(0);
      // The two halves of a surrogate pair cost four bytes together and six when counted apart.
      if (last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff) open.bytes -= 2;
      if (open.bytes < PEM_CAP && !(tail + chunk).includes(open.footer)) return '';
    }

    return this.flush(false);
  }

  end(): string {
    const output = this.flush(true);
    this.previous = '';
    return output;
  }

  private flush(final: boolean): string {
    const text = this.previous + this.pending;
    const result = scan(text, this.previous.length, final, this.dynamic);
    this.previous = text.charAt(result.cut - 1);
    this.pending = text.slice(result.cut);
    this.openPem = result.open;
    return result.output;
  }
}

export function createRedactor(options: { dynamicSecrets?: string[] }): Redactor {
  const dynamic = new DynamicSecrets(options.dynamicSecrets ?? []);
  return {
    redact: (text) => scan(text, 0, true, dynamic).output,
    stream: () => new Stream(dynamic),
  };
}
