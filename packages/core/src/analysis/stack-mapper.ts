import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { destinationOrigin, type OriginSet } from '../network/origin-set.js';
import { SafeHttpError, type SafeHttpClient } from '../network/safe-http-client.js';
import type { PathPolicy } from '../policy/path-policy.js';
import type { EvidenceItem, FailedResult, SourceLocation } from './failure-types.js';
import { EXCERPT_RADIUS, readSourceExcerpt, type SourceExcerpt } from './stack/excerpt.js';
import { parseV8Frames, type StackFrame } from './stack/frames.js';
import {
  decodeDataUrl,
  findSourceMappingUrl,
  MAP_DECODE_BUDGET_MS,
  MAP_FETCH_TIMEOUT_MS,
  MAX_DATA_MAP_BYTES,
  MAX_MAP_BYTES,
  MAX_MAP_MAPPINGS_LENGTH,
  MAX_MAP_SEGMENTS,
  MAX_MAPS_PER_RUN,
  originalPosition,
  parseSourceMap,
  SourceMapError,
  sourceMapHeader,
  type ParsedSourceMap,
} from './stack/source-maps.js';
import {
  firstWorkspacePath,
  sourceCandidates,
  toWorkspacePath,
  type MapContext,
  type WebRoot,
} from './stack/source-paths.js';
import {
  extractLoggedStacks,
  findRequestLine,
  normalisePath,
  type HttpMethod,
  type LoggedLine,
  type LoggedStack,
} from './stack/stderr.js';

// StackMapper (SPEC §8.3): turns browser page-error stacks and server stacks logged to stderr into
// workspace source locations. Browser bundles and their maps are fetched only through
// SafeHttpClient from OriginSet origins; server maps are read through PathPolicy. A 5xx response
// is correlated with a stack the owning service (or an upstream it is declared to proxy to) logged
// within ±2 s of the response itself (of the failing step when the response carries no time). A
// stack from another service counts only through a logged request line with the same method and
// path (an undeclared proxy), at lower confidence; without a correlated, mappable stack the
// response's location is `unknown`.

export interface StackMapperLimits {
  /** Fetched map size cap (bytes). */
  readonly maxMapBytes: number;
  /** Total time per script or map fetch (ms). */
  readonly fetchTimeoutMs: number;
  /** Decoded `data:` map size cap (bytes). */
  readonly maxDataMapBytes: number;
  /** Maps fetched over HTTP per run (per StackMapper instance). */
  readonly maxMapsPerRun: number;
  /** Scripts fetched over HTTP per run, to find their `sourceMappingURL`. */
  readonly maxScriptsPerRun: number;
  /** Script and server-file size cap (bytes). */
  readonly maxScriptBytes: number;
  /** Time budget for decoding one map (ms). */
  readonly decodeBudgetMs: number;
  /** Length cap of a map's encoded `mappings`; longer maps are refused without decoding. */
  readonly maxMapMappingsLength: number;
  /** Segment cap of a map, counted on the encoded text; larger maps are refused undecoded. */
  readonly maxMapSegments: number;
  /** Half-width of the stderr correlation window around the failing step (ms). */
  readonly correlationWindowMs: number;
  /** Lines of source on each side of an excerpted location. */
  readonly excerptRadius: number;
  /** Top locations that get an excerpt. */
  readonly maxExcerpts: number;
  /** Ranked locations returned. */
  readonly maxLocations: number;
}

export const DEFAULT_STACK_MAPPER_LIMITS: StackMapperLimits = {
  maxMapBytes: MAX_MAP_BYTES,
  fetchTimeoutMs: MAP_FETCH_TIMEOUT_MS,
  maxDataMapBytes: MAX_DATA_MAP_BYTES,
  maxMapsPerRun: MAX_MAPS_PER_RUN,
  maxScriptsPerRun: MAX_MAPS_PER_RUN,
  maxScriptBytes: MAX_MAP_BYTES,
  decodeBudgetMs: MAP_DECODE_BUDGET_MS,
  maxMapMappingsLength: MAX_MAP_MAPPINGS_LENGTH,
  maxMapSegments: MAX_MAP_SEGMENTS,
  correlationWindowMs: 2_000,
  excerptRadius: EXCERPT_RADIUS,
  maxExcerpts: 3,
  maxLocations: 10,
};

/** The part of SafeHttpClient the mapper uses. */
export type MapFetcher = Pick<SafeHttpClient, 'get'>;

export interface StackMapperOptions {
  readonly pathPolicy: PathPolicy;
  /** The run's OriginSet: scripts and maps outside it are never requested. */
  readonly origins: OriginSet;
  /** A SafeHttpClient built over the same OriginSet. */
  readonly http: MapFetcher;
  /** Applied to source excerpts and stack evidence text. */
  readonly redact: (text: string) => string;
  /** Directories served at an origin's root, used to place URL-relative map sources. */
  readonly webRoots?: readonly WebRoot[];
  readonly limits?: Partial<StackMapperLimits>;
  /** Cancels outstanding fetches (the run's signal). */
  readonly signal?: AbortSignal;
  /** Monotonic clock for the decode budget; injectable for tests. */
  readonly clock?: () => number;
}

/** A mapped frame, the structured observation of SPEC §8.3. */
export interface MappedLocation extends SourceLocation {
  readonly source: 'browser' | 'server';
  /** The evidence carrying the stack (a `page_error`/`console` item, or a new `stack` item). */
  readonly evidenceId: string;
  readonly functionName: string | null;
}

export type DropReason =
  | 'unsupported_location'
  | 'foreign_script'
  | 'foreign_map'
  | 'fetch_failed'
  | 'no_source_map'
  | 'map_limit'
  | 'map_too_large'
  | 'invalid_map'
  | 'decode_budget'
  | 'unmapped_position'
  | 'outside_workspace'
  | 'not_found'
  | 'dependency'
  /** The run was cancelled before the frame's map was loaded or decoded. */
  | 'cancelled';

/** A frame that yielded no location, with the reason (for diagnostics and tests). */
export interface DroppedFrame {
  readonly evidenceId: string;
  readonly location: string;
  readonly reason: DropReason;
}

/** One service's output as seen by the mapper. */
export interface ServiceOutput {
  readonly name: string;
  /** Origins the service answers on. */
  readonly origins: readonly string[];
  /** Ring buffer lines (`OutputLine` satisfies `LoggedLine`). */
  readonly lines: readonly LoggedLine[];
  /**
   * Services this one forwards requests to (a dev server proxying `/api`), from the project
   * configuration. A response on this service's origin may then carry an upstream's stack.
   */
  readonly proxiesTo?: readonly string[];
}

/**
 * An `http_response` evidence item may carry the time the browser received it (epoch ms). It is
 * then correlated around that time rather than around the whole failing step.
 */
export type TimedEvidenceItem = EvidenceItem & { readonly at?: number };

function responseTime(item: EvidenceItem): number | null {
  const at = (item as TimedEvidenceItem).at;
  return typeof at === 'number' && Number.isFinite(at) ? at : null;
}

/**
 * How a stack was tied to a 5xx response: its logged request line matched the response, it was
 * the only stack in the window, or it was one of several (lower confidence).
 */
export type CorrelationKind = 'request-line' | 'only-in-window' | 'one-of-several';

export type ServerErrorCorrelation =
  | {
      readonly evidenceId: string;
      readonly outcome: 'located';
      readonly service: string;
      readonly correlation: CorrelationKind;
      readonly stackEvidenceId: string;
      readonly confidence: number;
    }
  | {
      readonly evidenceId: string;
      readonly outcome: 'unknown';
      readonly reason: 'no_step_window' | 'no_correlated_stack' | 'stack_not_mappable';
      /** Set when a stack was correlated but none of its frames mapped into the workspace. */
      readonly stackEvidenceId?: string;
    };

export interface ServerCorrelationResult {
  readonly serverErrors: readonly ServerErrorCorrelation[];
  readonly locations: readonly MappedLocation[];
  /** New `stack` evidence items for the correlated stacks. */
  readonly stackEvidence: readonly EvidenceItem[];
  readonly dropped: readonly DroppedFrame[];
}

export interface StackMapResult {
  /** `unknown` when no frame mapped to a workspace file. */
  readonly location: 'mapped' | 'unknown';
  /** Ranked, best first; deduplicated by position. */
  readonly locations: readonly MappedLocation[];
  /** Redacted source around the top locations. */
  readonly excerpts: readonly SourceExcerpt[];
  readonly stackEvidence: readonly EvidenceItem[];
  /** One entry per 5xx `http_response` evidence item. */
  readonly serverErrors: readonly ServerErrorCorrelation[];
  readonly dropped: readonly DroppedFrame[];
}

interface FrameMapping {
  readonly locations: readonly Omit<MappedLocation, 'confidence' | 'evidenceId' | 'source'>[];
  readonly dropped: readonly DroppedFrame[];
}

type MapLoad =
  | { readonly ok: true; readonly parsed: ParsedSourceMap; readonly context: MapContext }
  | { readonly ok: false; readonly reason: DropReason };

/** Confidence of a deterministic mapping (browser stack, or a server stack given directly). */
const DIRECT_CONFIDENCE = 0.9;
/** Each further frame of the same stack is less likely to be the place to fix. */
const FRAME_DECAY = 0.8;
const CONFIDENCE = {
  requestLine: 0.9,
  requestLineAmbiguous: 0.75,
  onlyInWindow: 0.6,
  oneOfSeveral: 0.35,
  /** Multiplier for a request-line match from a service that does not own the origin. */
  undeclaredProxy: 0.8,
} as const;

const METHOD = /\b(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/;
const SCRIPT_EXTENSION = /\.[cm]?js$/i;

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function mapErrorReason(error: unknown): DropReason {
  if (error instanceof SourceMapError) {
    if (error.code === 'too_large' || error.code === 'too_complex') return 'map_too_large';
    if (error.code === 'decode_budget') return 'decode_budget';
    return 'invalid_map';
  }
  return 'invalid_map';
}

function fetchErrorReason(error: unknown): DropReason {
  if (error instanceof SafeHttpError) {
    if (error.code === 'origin_not_allowed' || error.code === 'address_not_allowed')
      return 'foreign_map';
    if (error.code === 'response_too_large') return 'map_too_large';
  }
  return 'fetch_failed';
}

/** A frame location as a filesystem path, or `null` for URLs and other non-file locations. */
function frameFilePath(location: string): string | null {
  if (location.startsWith('file:')) {
    try {
      return fileURLToPath(location);
    } catch {
      return null;
    }
  }
  if (/^[a-z]:[\\/]/i.test(location) || location.startsWith('\\\\') || location.startsWith('/')) {
    return location;
  }
  return null;
}

function rankFrames(
  mapping: FrameMapping,
  base: number,
  source: MappedLocation['source'],
  evidenceId: string,
): MappedLocation[] {
  return mapping.locations.map((location, index) => ({
    ...location,
    source,
    evidenceId,
    confidence: round(base * FRAME_DECAY ** index),
  }));
}

function nextStackIndex(evidence: readonly EvidenceItem[]): number {
  let max = 0;
  for (const item of evidence) {
    const match = /^stack#(\d+)$/.exec(item.id);
    if (match?.[1] !== undefined) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

interface Candidate {
  readonly service: string;
  readonly stack: LoggedStack;
}

/** Distance from a time to the window `[start, end]` (0 inside). */
function distance(at: number, start: number, end: number): number {
  if (at < start) return start - at;
  if (at > end) return at - end;
  return 0;
}

export class StackMapper {
  readonly #policy: PathPolicy;
  readonly #origins: OriginSet;
  readonly #http: MapFetcher;
  readonly #redact: (text: string) => string;
  readonly #webRoots: readonly WebRoot[];
  readonly #limits: StackMapperLimits;
  readonly #signal: AbortSignal | undefined;
  readonly #clock: () => number;
  readonly #browserMaps = new Map<string, Promise<MapLoad>>();
  readonly #fileMaps = new Map<string, Promise<MapLoad>>();
  #mapsFetched = 0;
  #scriptsFetched = 0;

  constructor(options: StackMapperOptions) {
    this.#policy = options.pathPolicy;
    this.#origins = options.origins;
    this.#http = options.http;
    this.#redact = options.redact;
    this.#webRoots = options.webRoots ?? [];
    this.#limits = { ...DEFAULT_STACK_MAPPER_LIMITS, ...options.limits };
    this.#signal = options.signal;
    this.#clock = options.clock ?? (() => performance.now());
  }

  /** Maps over HTTP fetched so far (capped by `maxMapsPerRun`). */
  get mapsFetched(): number {
    return this.#mapsFetched;
  }

  /** Maps a browser stack (page error or console message) to workspace locations. */
  async mapBrowserStack(
    stack: string,
    evidenceId: string,
  ): Promise<{ locations: MappedLocation[]; dropped: DroppedFrame[] }> {
    const mapping = await this.#mapBrowserFrames(parseV8Frames(stack), evidenceId);
    return {
      locations: rankFrames(mapping, DIRECT_CONFIDENCE, 'browser', evidenceId),
      dropped: [...mapping.dropped],
    };
  }

  /** Maps a Node stack trace (already source-mapped or not) to workspace locations. */
  async mapServerStack(
    stack: string,
    evidenceId: string,
  ): Promise<{ locations: MappedLocation[]; dropped: DroppedFrame[] }> {
    const mapping = await this.#mapServerFrames(parseV8Frames(stack), evidenceId);
    return {
      locations: rankFrames(mapping, DIRECT_CONFIDENCE, 'server', evidenceId),
      dropped: [...mapping.dropped],
    };
  }

  /**
   * Correlates every 5xx `http_response` evidence item of `result` with a stack logged by the
   * service that owns the response's origin (or an upstream it proxies to) within
   * ±`correlationWindowMs` of the response's own time (`at`), or of the failing step when the
   * response carries no time, and maps the chosen stack.
   */
  async correlateServerErrors(
    result: FailedResult,
    services: readonly ServiceOutput[],
  ): Promise<ServerCorrelationResult> {
    const serverErrors: ServerErrorCorrelation[] = [];
    const locations: MappedLocation[] = [];
    const stackEvidence: EvidenceItem[] = [];
    const dropped: DroppedFrame[] = [];
    const responses = result.evidence.filter(
      (item) => item.kind === 'http_response' && item.status !== undefined && item.status >= 500,
    );
    if (responses.length === 0) return { serverErrors, locations, stackEvidence, dropped };

    const stepWindow = this.#stepWindow(result);
    const stacksByService = services.map((service) => ({
      service,
      stacks: extractLoggedStacks(service.lines).filter((stack) => stack.frames.length > 0),
    }));
    let stackIndex = nextStackIndex(result.evidence);
    const evidenceByStack = new Map<LoggedStack, string>();
    const mappingByStack = new Map<LoggedStack, FrameMapping>();

    for (const response of responses) {
      const at = responseTime(response);
      const window = at === null ? stepWindow : { start: at, end: at };
      if (window === null) {
        serverErrors.push({
          evidenceId: response.id,
          outcome: 'unknown',
          reason: 'no_step_window',
        });
        continue;
      }
      const pick = this.#pickStack(response, window, stacksByService);
      if (pick === null) {
        serverErrors.push({
          evidenceId: response.id,
          outcome: 'unknown',
          reason: 'no_correlated_stack',
        });
        continue;
      }
      let stackId = evidenceByStack.get(pick.candidate.stack);
      if (stackId === undefined) {
        stackId = `stack#${String(stackIndex)}`;
        stackIndex += 1;
        evidenceByStack.set(pick.candidate.stack, stackId);
        stackEvidence.push({
          id: stackId,
          kind: 'stack',
          text: this.#redact(pick.candidate.stack.lines.join('\n')),
          service: pick.candidate.service,
        });
      }
      let mapping = mappingByStack.get(pick.candidate.stack);
      if (mapping === undefined) {
        mapping = await this.#mapServerFrames(pick.candidate.stack.frames, stackId);
        mappingByStack.set(pick.candidate.stack, mapping);
        dropped.push(...mapping.dropped);
      }
      if (mapping.locations.length === 0) {
        serverErrors.push({
          evidenceId: response.id,
          outcome: 'unknown',
          reason: 'stack_not_mappable',
          stackEvidenceId: stackId,
        });
        continue;
      }
      locations.push(...rankFrames(mapping, pick.confidence, 'server', stackId));
      serverErrors.push({
        evidenceId: response.id,
        outcome: 'located',
        service: pick.candidate.service,
        correlation: pick.correlation,
        stackEvidenceId: stackId,
        confidence: pick.confidence,
      });
    }
    return { serverErrors, locations, stackEvidence, dropped };
  }

  /**
   * Everything for one failed result: browser stacks from `page_error`/`console` evidence,
   * correlated server stacks for 5xx responses, ranked locations and redacted excerpts.
   */
  async locate(
    result: FailedResult,
    services: readonly ServiceOutput[] = [],
  ): Promise<StackMapResult> {
    const all: MappedLocation[] = [];
    const dropped: DroppedFrame[] = [];
    for (const item of result.evidence) {
      if (item.kind !== 'page_error' && item.kind !== 'console') continue;
      const frames = parseV8Frames(item.text);
      if (frames.length === 0) continue;
      const mapping = await this.#mapBrowserFrames(frames, item.id);
      all.push(...rankFrames(mapping, DIRECT_CONFIDENCE, 'browser', item.id));
      dropped.push(...mapping.dropped);
    }
    const server = await this.correlateServerErrors(result, services);
    all.push(...server.locations);
    dropped.push(...server.dropped);

    const seen = new Set<string>();
    const locations = all
      .map((location, order) => ({ location, order }))
      .sort((a, b) => b.location.confidence - a.location.confidence || a.order - b.order)
      .map(({ location }) => location)
      .filter((location) => {
        const key = `${location.file}:${String(location.line)}:${String(location.column)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, this.#limits.maxLocations);

    const excerpts: SourceExcerpt[] = [];
    const excerpted = new Set<string>();
    for (const location of locations) {
      if (excerpts.length >= this.#limits.maxExcerpts) break;
      const key = `${location.file}:${String(location.line)}`;
      if (excerpted.has(key)) continue;
      excerpted.add(key);
      const excerpt = await readSourceExcerpt(
        this.#policy,
        location.file,
        location.line,
        this.#redact,
        this.#limits.excerptRadius,
      );
      if (excerpt !== null) excerpts.push(excerpt);
    }

    return {
      location: locations.length > 0 ? 'mapped' : 'unknown',
      locations,
      excerpts,
      stackEvidence: server.stackEvidence,
      serverErrors: server.serverErrors,
      dropped,
    };
  }

  #stepWindow(result: FailedResult): { start: number; end: number } | null {
    const started = result.stepStartedAt === null ? Number.NaN : Date.parse(result.stepStartedAt);
    const ended = result.stepEndedAt === null ? Number.NaN : Date.parse(result.stepEndedAt);
    const start = Number.isNaN(started) ? ended : started;
    const end = Number.isNaN(ended) ? started : ended;
    if (Number.isNaN(start) || Number.isNaN(end)) return null;
    return { start: Math.min(start, end), end: Math.max(start, end) };
  }

  #pickStack(
    response: EvidenceItem,
    window: { start: number; end: number },
    stacksByService: readonly { service: ServiceOutput; stacks: readonly LoggedStack[] }[],
  ): { candidate: Candidate; correlation: CorrelationKind; confidence: number } | null {
    const target = this.#requestOf(response);
    const origin = response.url === undefined ? null : destinationOrigin(response.url);
    const from = window.start - this.#limits.correlationWindowMs;
    const to = window.end + this.#limits.correlationWindowMs;

    // Only the service that answered on the response's origin, and the upstreams it is declared
    // to proxy to, can have logged the stack behind it.
    const owners = new Set<string>();
    for (const { service } of stacksByService) {
      if (
        response.service === service.name ||
        (origin !== null && service.origins.some((o) => destinationOrigin(o) === origin))
      ) {
        owners.add(service.name);
      }
    }
    for (const { service } of stacksByService) {
      if (!owners.has(service.name)) continue;
      for (const upstream of service.proxiesTo ?? []) owners.add(upstream);
    }

    const inWindow: Candidate[] = [];
    const elsewhere: Candidate[] = [];
    for (const { service, stacks } of stacksByService) {
      const pool = owners.has(service.name) ? inWindow : elsewhere;
      for (const stack of stacks) {
        if (stack.at >= from && stack.at <= to) pool.push({ service: service.name, stack });
      }
    }
    const closest = (pool: readonly Candidate[]): Candidate | null => {
      let best: Candidate | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const candidate of pool) {
        const d = distance(candidate.stack.at, window.start, window.end);
        if (d < bestDistance) {
          best = candidate;
          bestDistance = d;
        }
      }
      return best;
    };

    if (target !== null) {
      const matching = inWindow.filter((candidate) => {
        const request = candidate.stack.request;
        if (request?.path !== target.path) return false;
        return target.method === null || request.method === target.method;
      });
      const best = closest(matching);
      if (best !== null) {
        return {
          candidate: best,
          correlation: 'request-line',
          confidence:
            matching.length === 1 ? CONFIDENCE.requestLine : CONFIDENCE.requestLineAmbiguous,
        };
      }
    }

    // A stack that names another request belongs to that request; only unlabelled stacks remain.
    const unlabelled = inWindow.filter((candidate) => candidate.stack.request === null);
    const best = closest(unlabelled);
    if (best === null) {
      // An undeclared proxy (a dev server forwarding `/api`): another service of the run may
      // have logged the request, but only a request line naming the same method and path ties
      // its stack to the response, and at a lower confidence. Unlabelled stacks never qualify.
      const method = target?.method ?? null;
      if (target === null || method === null) return null;
      const proxied = elsewhere.filter(
        (candidate) =>
          candidate.stack.request?.path === target.path &&
          candidate.stack.request.method === method,
      );
      const upstream = closest(proxied);
      if (upstream === null) return null;
      const base = proxied.length === 1 ? CONFIDENCE.requestLine : CONFIDENCE.requestLineAmbiguous;
      return {
        candidate: upstream,
        correlation: 'request-line',
        confidence: round(base * CONFIDENCE.undeclaredProxy),
      };
    }
    const correlation: CorrelationKind =
      unlabelled.length === 1 ? 'only-in-window' : 'one-of-several';
    return {
      candidate: best,
      correlation,
      confidence:
        correlation === 'only-in-window' ? CONFIDENCE.onlyInWindow : CONFIDENCE.oneOfSeveral,
    };
  }

  #requestOf(response: EvidenceItem): { method: HttpMethod | null; path: string } | null {
    const method = (METHOD.exec(response.text)?.[1] ?? null) as HttpMethod | null;
    if (response.url !== undefined && URL.canParse(response.url)) {
      return { method, path: normalisePath(new URL(response.url).pathname) };
    }
    const line = findRequestLine(response.text);
    return line === null ? null : { method: line.method, path: line.path };
  }

  async #mapBrowserFrames(
    frames: readonly StackFrame[],
    evidenceId: string,
  ): Promise<FrameMapping> {
    const locations: Omit<MappedLocation, 'confidence' | 'evidenceId' | 'source'>[] = [];
    const dropped: DroppedFrame[] = [];
    const drop = (frame: StackFrame, reason: DropReason): void => {
      dropped.push({ evidenceId, location: frame.location, reason });
    };
    for (const frame of frames) {
      if (this.#isCancelled()) {
        drop(frame, 'cancelled');
        continue;
      }
      if (!URL.canParse(frame.location)) {
        drop(frame, 'unsupported_location');
        continue;
      }
      const url = new URL(frame.location);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        drop(frame, 'unsupported_location');
        continue;
      }
      if (!this.#origins.has(url)) {
        drop(frame, 'foreign_script');
        continue;
      }
      url.hash = '';
      const load = await this.#browserMap(url.href);
      if (this.#isCancelled()) {
        drop(frame, 'cancelled');
        continue;
      }
      if (!load.ok) {
        drop(frame, load.reason);
        continue;
      }
      const position = originalPosition(load.parsed, frame.line, frame.column);
      if (position === null) {
        drop(frame, 'unmapped_position');
        continue;
      }
      const file = await firstWorkspacePath(
        this.#policy,
        sourceCandidates(position.source, load.parsed.sourceRoot, load.context),
      );
      if (!file.ok) {
        drop(frame, file.reason);
        continue;
      }
      locations.push({
        file: file.file,
        line: position.line,
        column: position.column,
        via: 'browser-source-map',
        functionName: position.name ?? frame.functionName,
      });
    }
    return { locations, dropped };
  }

  #browserMap(scriptUrl: string): Promise<MapLoad> {
    let load = this.#browserMaps.get(scriptUrl);
    if (load === undefined) {
      load = this.#loadBrowserMap(scriptUrl);
      this.#browserMaps.set(scriptUrl, load);
    }
    return load;
  }

  async #loadBrowserMap(scriptUrl: string): Promise<MapLoad> {
    if (this.#scriptsFetched >= this.#limits.maxScriptsPerRun)
      return { ok: false, reason: 'map_limit' };
    this.#scriptsFetched += 1;
    let reference: string | null;
    try {
      const script = await this.#http.get(scriptUrl, this.#fetchInit(this.#limits.maxScriptBytes));
      if (script.status !== 200) return { ok: false, reason: 'fetch_failed' };
      reference = sourceMapHeader(script.headers) ?? findSourceMappingUrl(script.text());
    } catch (error) {
      return {
        ok: false,
        reason:
          fetchErrorReason(error) === 'foreign_map' ? 'foreign_script' : fetchErrorReason(error),
      };
    }
    if (reference === null) return { ok: false, reason: 'no_source_map' };

    let text: string;
    let context: MapContext;
    if (reference.startsWith('data:')) {
      try {
        text = decodeDataUrl(reference, this.#limits.maxDataMapBytes);
      } catch (error) {
        return { ok: false, reason: mapErrorReason(error) };
      }
      context = { kind: 'url', url: scriptUrl, webRoots: this.#webRoots };
    } else {
      if (!URL.canParse(reference, scriptUrl)) return { ok: false, reason: 'invalid_map' };
      const mapUrl = new URL(reference, scriptUrl);
      // Checked here as well as in SafeHttpClient: a foreign map is never requested.
      if (!this.#origins.has(mapUrl)) return { ok: false, reason: 'foreign_map' };
      if (this.#mapsFetched >= this.#limits.maxMapsPerRun)
        return { ok: false, reason: 'map_limit' };
      this.#mapsFetched += 1;
      try {
        const response = await this.#http.get(mapUrl, this.#fetchInit(this.#limits.maxMapBytes));
        if (response.status !== 200) return { ok: false, reason: 'fetch_failed' };
        text = response.text();
      } catch (error) {
        return { ok: false, reason: fetchErrorReason(error) };
      }
      context = { kind: 'url', url: mapUrl.href, webRoots: this.#webRoots };
    }
    return this.#parse(text, context);
  }

  #fetchInit(maxResponseBytes: number): {
    maxResponseBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
  } {
    return this.#signal === undefined
      ? { maxResponseBytes, timeoutMs: this.#limits.fetchTimeoutMs }
      : { maxResponseBytes, timeoutMs: this.#limits.fetchTimeoutMs, signal: this.#signal };
  }

  #isCancelled(): boolean {
    return this.#signal?.aborted === true;
  }

  #parse(text: string, context: MapContext): MapLoad {
    if (this.#isCancelled()) return { ok: false, reason: 'cancelled' };
    try {
      return {
        ok: true,
        parsed: parseSourceMap(text, this.#limits.decodeBudgetMs, this.#clock, {
          maxMappingsLength: this.#limits.maxMapMappingsLength,
          maxSegments: this.#limits.maxMapSegments,
        }),
        context,
      };
    } catch (error) {
      return { ok: false, reason: mapErrorReason(error) };
    }
  }

  async #mapServerFrames(frames: readonly StackFrame[], evidenceId: string): Promise<FrameMapping> {
    const locations: Omit<MappedLocation, 'confidence' | 'evidenceId' | 'source'>[] = [];
    const dropped: DroppedFrame[] = [];
    for (const frame of frames) {
      const drop = (reason: DropReason): void => {
        dropped.push({ evidenceId, location: frame.location, reason });
      };
      if (this.#isCancelled()) {
        drop('cancelled');
        continue;
      }
      const filePath = frameFilePath(frame.location);
      if (filePath === null) {
        drop('unsupported_location');
        continue;
      }
      const resolved = await toWorkspacePath(this.#policy, filePath);
      if (!resolved.ok) {
        drop(resolved.reason);
        continue;
      }
      if (!SCRIPT_EXTENSION.test(resolved.file)) {
        // Already a source position (Node applied the map through --enable-source-maps).
        locations.push({
          file: resolved.file,
          line: frame.line,
          column: frame.column,
          via: 'server-stack',
          functionName: frame.functionName,
        });
        continue;
      }
      const load = await this.#fileMap(resolved.file);
      if (this.#isCancelled()) {
        drop('cancelled');
        continue;
      }
      if (!load.ok) {
        if (load.reason !== 'no_source_map') {
          drop(load.reason);
          continue;
        }
        // Plain JavaScript without a map is its own source.
        locations.push({
          file: resolved.file,
          line: frame.line,
          column: frame.column,
          via: 'server-stack',
          functionName: frame.functionName,
        });
        continue;
      }
      const position = originalPosition(load.parsed, frame.line, frame.column);
      if (position === null) {
        drop('unmapped_position');
        continue;
      }
      const file = await firstWorkspacePath(
        this.#policy,
        sourceCandidates(position.source, load.parsed.sourceRoot, load.context),
      );
      if (!file.ok) {
        drop(file.reason);
        continue;
      }
      locations.push({
        file: file.file,
        line: position.line,
        column: position.column,
        via: 'server-source-map',
        functionName: position.name ?? frame.functionName,
      });
    }
    return { locations, dropped };
  }

  #fileMap(scriptFile: string): Promise<MapLoad> {
    let load = this.#fileMaps.get(scriptFile);
    if (load === undefined) {
      load = this.#loadFileMap(scriptFile);
      this.#fileMaps.set(scriptFile, load);
    }
    return load;
  }

  /** Reads the map of a workspace script: its `sourceMappingURL`, else the adjacent `.map`. */
  async #loadFileMap(scriptFile: string): Promise<MapLoad> {
    const scriptPath = path.join(this.#policy.root, scriptFile);
    let script: string;
    try {
      script = await this.#policy.readFile(scriptFile, { maxBytes: this.#limits.maxScriptBytes });
    } catch {
      return { ok: false, reason: 'not_found' };
    }
    const reference = findSourceMappingUrl(script);
    if (reference?.startsWith('data:') === true) {
      try {
        const text = decodeDataUrl(reference, this.#limits.maxDataMapBytes);
        return this.#parse(text, { kind: 'file', path: scriptPath });
      } catch (error) {
        return { ok: false, reason: mapErrorReason(error) };
      }
    }
    let mapCandidate: string;
    if (reference === null) {
      mapCandidate = `${scriptPath}.map`;
    } else if (reference.startsWith('file:')) {
      try {
        mapCandidate = fileURLToPath(reference);
      } catch {
        return { ok: false, reason: 'invalid_map' };
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(reference) && !/^[a-z]:[\\/]/i.test(reference)) {
      // A server script never makes the mapper fetch a remote map.
      return { ok: false, reason: 'no_source_map' };
    } else {
      let decoded = reference;
      try {
        decoded = decodeURIComponent(reference);
      } catch {
        // Keep the raw reference.
      }
      mapCandidate = path.resolve(path.dirname(scriptPath), decoded);
    }
    const mapFile = await toWorkspacePath(this.#policy, mapCandidate);
    if (!mapFile.ok) {
      return {
        ok: false,
        reason: mapFile.reason === 'not_found' ? 'no_source_map' : mapFile.reason,
      };
    }
    let text: string;
    try {
      text = await this.#policy.readFile(mapFile.file, { maxBytes: this.#limits.maxMapBytes });
    } catch {
      return { ok: false, reason: 'map_too_large' };
    }
    return this.#parse(text, { kind: 'file', path: path.join(this.#policy.root, mapFile.file) });
  }
}
