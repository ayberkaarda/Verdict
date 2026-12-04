import {
  AppPathSchema,
  LlmTestSpecSchema,
  StepSchema,
  matchUrlPattern,
  parseUrlPattern,
  type ParsedUrlPattern,
  type Step,
  type TestSpec,
} from '@verdict/shared';
import type { CrawledPage } from '../browser/crawler.js';
import type { RouteEntry } from '../project/types.js';

export enum SpecRejectionReason {
  InvalidSchema = 'invalid_schema',
  UnknownRoute = 'unknown_route',
  DuplicateSlug = 'duplicate_slug',
  DuplicateSteps = 'duplicate_steps',
  DuplicateTitle = 'duplicate_title',
  TooManySteps = 'too_many_steps',
}

type SpecIdentity = Readonly<Pick<TestSpec, 'slug' | 'title'>> & { readonly steps: readonly Step[] };

export interface SpecValidatorOptions {
  readonly routes: readonly Pick<RouteEntry, 'path'>[];
  readonly pages: readonly Pick<CrawledPage, 'requestedUrl'>[];
  readonly existingSpecs?: readonly SpecIdentity[];
  /** Optional cap below the shared schema's hard limit. */
  readonly maxSteps?: number;
}

export type SpecValidationResult =
  | { readonly accepted: true; readonly spec: TestSpec & { origin: 'llm' } }
  | { readonly accepted: false; readonly reason: SpecRejectionReason };

const TITLE_SIMILARITY_THRESHOLD = 0.8;

function appUrl(path: string): URL {
  return new URL(path, 'http://localhost');
}

function pathAndSearch({ pathname, search }: URL): string {
  return `${pathname}${search}`;
}

/** Converts discovered route parameters to the shared pattern grammar. */
function routePattern(path: string): string {
  const queryStart = path.indexOf('?');
  const pathname = queryStart === -1 ? path : path.slice(0, queryStart);
  const query = queryStart === -1 ? '' : path.slice(queryStart);
  const segments = pathname.split('/').map((segment) => {
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(segment)) return '**';
    if (/^\[\.\.\.[^\]]+\]$/.test(segment)) return '*/**';
    if (/^(?:\[[^\]]+\]|:[\w-]+|\{[\w-]+\})$/.test(segment)) return '*';
    return segment;
  });
  return `${segments.join('/')}${query}`;
}

function stepsKey(steps: readonly Step[]): string {
  const normalized = steps.map((step) => {
    // The schema supplies defaults and orders fields consistently, including nested locators.
    const parsed = StepSchema.parse(step);
    if (parsed.action !== 'goto') return parsed;
    const url = appUrl(parsed.path);
    return { ...parsed, path: `${pathAndSearch(url)}${url.hash}` };
  });
  return JSON.stringify(normalized);
}

function titleTokens(title: string): ReadonlySet<string> {
  return new Set(title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu));
}

function similarTitle(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  return intersection >= TITLE_SIMILARITY_THRESHOLD * (a.size + b.size - intersection);
}

function reject(reason: SpecRejectionReason): SpecValidationResult {
  return { accepted: false, reason };
}

/** Validates one stream element at a time and remembers accepted and kept specs across retries. */
export class SpecValidator {
  private readonly routePatterns: ParsedUrlPattern[] = [];
  private readonly knownPaths = new Set<string>();
  private readonly slugs = new Set<string>();
  private readonly stepLists = new Set<string>();
  private readonly titles: ReadonlySet<string>[] = [];
  private readonly maxSteps: number | undefined;

  constructor({ routes, pages, existingSpecs = [], maxSteps }: SpecValidatorOptions) {
    if (maxSteps !== undefined && (!Number.isSafeInteger(maxSteps) || maxSteps < 1)) {
      throw new RangeError('maxSteps must be a positive safe integer');
    }
    this.maxSteps = maxSteps;
    for (const { path } of routes) {
      const pattern = routePattern(path);
      const parsed = parseUrlPattern(pattern);
      if (parsed.ok) this.routePatterns.push(parsed.pattern);
      // Concrete routes outside the pattern grammar can still be matched literally.
      else if (pattern === path && !path.includes('*') && AppPathSchema.safeParse(path).success) {
        this.knownPaths.add(pathAndSearch(appUrl(path)));
      }
    }
    for (const { requestedUrl } of pages) {
      // The requested URL is on the entry origin; a redirect target may be on a sibling origin.
      if (requestedUrl.includes('[REDACTED:')) continue;
      const url = URL.parse(requestedUrl);
      if (url?.protocol === 'http:' || url?.protocol === 'https:') {
        this.knownPaths.add(pathAndSearch(url));
      }
    }
    for (const spec of existingSpecs) {
      this.remember(spec.slug, stepsKey(spec.steps), titleTokens(spec.title));
    }
  }

  validate(input: unknown): SpecValidationResult {
    const parsed = LlmTestSpecSchema.safeParse(input);
    if (!parsed.success) {
      const tooManySteps = parsed.error.issues.some(
        (issue) => issue.code === 'too_big' && issue.path.length === 1 && issue.path[0] === 'steps',
      );
      return reject(
        tooManySteps ? SpecRejectionReason.TooManySteps : SpecRejectionReason.InvalidSchema,
      );
    }

    const { slug, steps, title } = parsed.data;
    if (this.maxSteps !== undefined && steps.length > this.maxSteps) {
      return reject(SpecRejectionReason.TooManySteps);
    }
    for (const step of steps) {
      if (step.action === 'goto' && !this.isKnownPath(pathAndSearch(appUrl(step.path)))) {
        return reject(SpecRejectionReason.UnknownRoute);
      }
    }
    if (this.slugs.has(slug)) return reject(SpecRejectionReason.DuplicateSlug);
    const key = stepsKey(steps);
    if (this.stepLists.has(key)) return reject(SpecRejectionReason.DuplicateSteps);
    const tokens = titleTokens(title);
    if (this.titles.some((existing) => similarTitle(existing, tokens))) {
      return reject(SpecRejectionReason.DuplicateTitle);
    }

    this.remember(slug, key, tokens);
    return { accepted: true, spec: { ...parsed.data, origin: 'llm' } };
  }

  private isKnownPath(path: string): boolean {
    return (
      this.knownPaths.has(path) || this.routePatterns.some((pattern) => matchUrlPattern(pattern, path))
    );
  }

  private remember(slug: string, key: string, tokens: ReadonlySet<string>): void {
    this.slugs.add(slug);
    this.stepLists.add(key);
    this.titles.push(tokens);
  }
}
