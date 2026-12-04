import { AnyMap, decodedMappings, traceSegment, type TraceMap } from '@jridgewell/trace-mapping';

// Source map helpers (SPEC §8.3): locating the `sourceMappingURL` of a script, decoding `data:`
// maps locally under a size cap, parsing under a time budget and looking up one position.

export const MAX_MAP_BYTES = 20 * 1024 * 1024;
export const MAP_FETCH_TIMEOUT_MS = 10_000;
export const MAX_DATA_MAP_BYTES = 5 * 1024 * 1024;
export const MAX_MAPS_PER_RUN = 20;
export const MAP_DECODE_BUDGET_MS = 2_000;
/** Length cap of a map's `mappings` text (summed over the sections of an indexed map). */
export const MAX_MAP_MAPPINGS_LENGTH = 8 * 1024 * 1024;
/** Cap on decoded segments (summed over sections), counted from the encoded text. */
export const MAX_MAP_SEGMENTS = 2_000_000;
/** Cap on `sources` entries and on sections (indexed maps). */
export const MAX_MAP_SOURCES = 20_000;
export const MAX_MAP_SECTIONS = 1_000;

export class SourceMapError extends Error {
  override readonly name = 'SourceMapError';
  constructor(
    readonly code:
      'invalid_data_url' | 'too_large' | 'invalid_map' | 'decode_budget' | 'too_complex',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const MAPPING_COMMENT = /(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=\s*([^\s'"*]+)/g;

/** The last `sourceMappingURL` comment of a script, or `null`. */
export function findSourceMappingUrl(script: string): string | null {
  // Only the tail is searched: the comment must be at the end, and a huge script stays cheap.
  const tail = script.length > 4096 ? script.slice(-4096) : script;
  let last: string | null = null;
  for (const match of tail.matchAll(MAPPING_COMMENT)) last = match[1] ?? null;
  if (last !== null) return last;
  // A long inline `data:` map does not fit in the tail; look for its start instead.
  const index = script.lastIndexOf('sourceMappingURL=data:');
  if (index < 0) return null;
  const rest = script.slice(index + 'sourceMappingURL='.length);
  const end = rest.search(/[\s'"*]/);
  return end < 0 ? rest : rest.slice(0, end);
}

/** The map reference from response headers (`SourceMap`, `X-SourceMap`), or `null`. */
export function sourceMapHeader(headers: Readonly<Record<string, string>>): string | null {
  return headers['sourcemap'] ?? headers['x-sourcemap'] ?? null;
}

/**
 * Decodes a `data:` URL map without any network access. The decoded size is checked against
 * `maxBytes` before decoding (from the encoded length) and again after.
 */
export function decodeDataUrl(url: string, maxBytes = MAX_DATA_MAP_BYTES): string {
  if (!url.startsWith('data:')) throw new SourceMapError('invalid_data_url', 'Not a data: URL');
  const comma = url.indexOf(',');
  if (comma < 0) throw new SourceMapError('invalid_data_url', 'Malformed data: URL');
  const meta = url.slice('data:'.length, comma).toLowerCase();
  const payload = url.slice(comma + 1);
  const base64 = meta.split(';').includes('base64');
  const estimate = base64 ? Math.floor((payload.length * 3) / 4) : payload.length;
  if (estimate > maxBytes * (base64 ? 1 : 3)) {
    throw new SourceMapError('too_large', `Inline map larger than ${String(maxBytes)} bytes`);
  }
  let decoded: Buffer;
  try {
    decoded = base64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload));
  } catch (error) {
    throw new SourceMapError('invalid_data_url', 'Malformed data: URL payload', { cause: error });
  }
  if (decoded.length > maxBytes) {
    throw new SourceMapError('too_large', `Inline map larger than ${String(maxBytes)} bytes`);
  }
  return decoded.toString('utf8');
}

/** A parsed map and the raw source list its segments index into. */
export interface ParsedSourceMap {
  readonly map: TraceMap;
  readonly sources: readonly (string | null)[];
  readonly sourceRoot: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Bounds on the work a map may cause, checked on the encoded map before anything is decoded. */
export interface MapComplexityCaps {
  readonly maxMappingsLength: number;
  readonly maxSegments: number;
  readonly maxSources: number;
  readonly maxSections: number;
}

export const DEFAULT_MAP_COMPLEXITY_CAPS: MapComplexityCaps = {
  maxMappingsLength: MAX_MAP_MAPPINGS_LENGTH,
  maxSegments: MAX_MAP_SEGMENTS,
  maxSources: MAX_MAP_SOURCES,
  maxSections: MAX_MAP_SECTIONS,
};

/** Segments a `mappings` text decodes into: one per non-empty `,`/`;`-separated field. */
function countSegments(mappings: string): number {
  let count = 0;
  let open = false;
  for (let index = 0; index < mappings.length; index++) {
    const code = mappings.charCodeAt(index);
    if (code === 44 || code === 59) {
      // `,` or `;` ends a field.
      open = false;
    } else if (!open) {
      open = true;
      count += 1;
    }
  }
  return count;
}

/** Throws `too_complex` when the encoded map would exceed `caps` once decoded. */
function checkComplexity(raw: Record<string, unknown>, caps: MapComplexityCaps): void {
  const totals = { length: 0, segments: 0, sources: 0, sections: 0 };
  const refuse = (what: string): never => {
    throw new SourceMapError('too_complex', `Source map exceeds the ${what} cap`);
  };
  const visit = (map: Record<string, unknown>, depth: number): void => {
    if (depth > 4) refuse('nesting');
    const sections = map['sections'];
    if (Array.isArray(sections)) {
      totals.sections += sections.length;
      if (totals.sections > caps.maxSections) refuse('section');
      for (const section of sections as unknown[]) {
        const inner = isRecord(section) ? section['map'] : undefined;
        if (isRecord(inner)) visit(inner, depth + 1);
      }
      return;
    }
    const sources = map['sources'];
    if (Array.isArray(sources)) {
      totals.sources += sources.length;
      if (totals.sources > caps.maxSources) refuse('source');
    }
    const mappings = map['mappings'];
    if (typeof mappings !== 'string') return;
    totals.length += mappings.length;
    if (totals.length > caps.maxMappingsLength) refuse('mappings length');
    totals.segments += countSegments(mappings);
    if (totals.segments > caps.maxSegments) refuse('segment');
  };
  visit(raw, 0);
}

/**
 * Parses and fully decodes a map. The work is bounded before decoding: the encoded map must stay
 * within `caps` (mappings length, segment, source and section counts) or it is refused without
 * being decoded. Decoding itself is synchronous, so the time budget is checked again once it is
 * done.
 */
export function parseSourceMap(
  text: string,
  budgetMs = MAP_DECODE_BUDGET_MS,
  now: () => number = () => performance.now(),
  caps: Partial<MapComplexityCaps> = {},
): ParsedSourceMap {
  const started = now();
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, ''));
  } catch (error) {
    throw new SourceMapError('invalid_map', 'Source map is not valid JSON', { cause: error });
  }
  if (!isRecord(raw) || raw['version'] !== 3) {
    throw new SourceMapError('invalid_map', 'Not a version 3 source map');
  }
  checkComplexity(raw, { ...DEFAULT_MAP_COMPLEXITY_CAPS, ...caps });
  let map: TraceMap;
  try {
    map = new AnyMap(raw as unknown as ConstructorParameters<typeof AnyMap>[0]);
    decodedMappings(map);
  } catch (error) {
    throw new SourceMapError('invalid_map', 'Source map could not be decoded', { cause: error });
  }
  if (now() - started > budgetMs) {
    throw new SourceMapError('decode_budget', `Decoding took longer than ${String(budgetMs)} ms`);
  }
  // Sectioned maps are flattened; their sources then already include each section's root.
  const sourceRoot =
    typeof raw['sourceRoot'] === 'string' && !('sections' in raw) ? raw['sourceRoot'] : '';
  return { map, sources: map.sources, sourceRoot };
}

/** An original position; `line` and `column` are 1-based. */
export interface OriginalPosition {
  /** The raw source entry (sourceRoot not applied). */
  readonly source: string;
  readonly line: number;
  readonly column: number;
  readonly name: string | null;
}

/** Maps a 1-based generated position to its original position, or `null`. */
export function originalPosition(
  parsed: ParsedSourceMap,
  line: number,
  column: number,
): OriginalPosition | null {
  const segment = traceSegment(parsed.map, line - 1, column - 1);
  if (segment?.length !== 4 && segment?.length !== 5) return null;
  const source = parsed.sources[segment[1]];
  if (source === undefined || source === null) return null;
  const name = segment.length === 5 ? (parsed.map.names[segment[4]] ?? null) : null;
  return { source, line: segment[2] + 1, column: segment[3] + 1, name };
}
