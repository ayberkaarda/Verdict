import type { FindingCategory, Severity } from '@verdict/shared';

export interface KnownFailureRule {
  readonly id: string;
  readonly source: 'console' | 'page_error' | 'network' | 'stderr';
  readonly match: string | RegExp;
  readonly category: FindingCategory;
  readonly severity: Severity;
  readonly title: string;
  /** Templates can reference numbered regex captures as $1, $2, and so on. */
  readonly rootCause: string;
  readonly recommendation: string;
  readonly tags: readonly string[];
}

function forSources(
  rule: Omit<KnownFailureRule, 'source'>,
  ...sources: KnownFailureRule['source'][]
): KnownFailureRule[] {
  return sources.map((source) => ({ ...rule, source }));
}

const missingEnvironmentVariable = {
  id: 'missing-environment-variable',
  category: 'config',
  severity: 'high',
  title: 'Missing environment variable',
  rootCause: 'The app reported that the required environment variable $1 is missing.',
  recommendation: 'Set the variable in the affected service environment and restart the service.',
  tags: ['env', 'nextjs', 'vite', 'nestjs', 'nodejs'],
} as const;

const chunkLoadFailure = {
  id: 'chunk-load-failed',
  category: 'frontend',
  severity: 'high',
  title: 'Application asset failed to load',
  rootCause: 'The page could not load an application asset. The HTML and deployed assets may be from different builds.',
  recommendation: 'Verify the referenced asset exists in the deployed build and invalidate stale HTML or service worker caches.',
  tags: ['chunk', 'assets', 'nextjs', 'vite', 'webpack'],
} as const;

// First match wins. Startup and database errors take precedence over their browser symptoms.
// Explicit browser blocks, API responses and asset errors precede generic fetch and rejection errors.
// Regexes are stateless, with bounded gaps or anchored scans and no nested quantifiers.
export const knownFailureRules: readonly KnownFailureRule[] = [
  ...forSources({
    id: 'port-in-use',
    match: /\bEADDRINUSE\b/i,
    category: 'config',
    severity: 'high',
    title: 'Service port is already in use',
    rootCause: 'The service failed to bind to its configured address because it is already in use.',
    recommendation: 'Identify the listener and stop it if appropriate, or configure the service and its clients to use a free port.',
    tags: ['port', 'nodejs', 'nextjs', 'vite', 'express'],
  }, 'stderr', 'page_error', 'console'),
  ...forSources({
    ...missingEnvironmentVariable,
    match: /\b(?:[Ee]nvironment variable not found:[ \t]{0,8}|(?:[Mm]issing (?:required )?|[Rr]equired )(?:environment|env) var(?:iable)?[ \t:]{1,8})["'`]?([A-Z_][A-Z0-9_]{0,127})\b/,
  }, 'stderr', 'page_error', 'console'),
  ...forSources({
    ...missingEnvironmentVariable,
    match: /\b(?:process\.env\.|(?:environment|env)[ \t]{1,8}var(?:iable)?[ \t:]{1,8}["'`]?)([a-z_][a-z\d_]{0,127})["'`]?(?:[ \t]{1,8}is[ \t]{1,8}|[ \t=]{1,8})(?:missing|required|not set|undefined)\b/i,
  }, 'stderr', 'page_error', 'console'),
  ...forSources({
    ...missingEnvironmentVariable,
    match: /\bInvalid environment variables:[ \t]{0,8}\{[ \t]{0,8}["']?([A-Z_][A-Z0-9_]{0,127})["']?:[ \t]{0,8}\[[ \t]{0,8}["']Required["']/,
  }, 'stderr', 'page_error', 'console'),
  ...forSources({
    id: 'database-connection-failed',
    match: /\b(SQLITE_CANTOPEN|Mongo(?:ServerSelection|Network(?:Timeout)?)Error|ER_(?:CON_COUNT_ERROR|ACCESS_DENIED_ERROR)|PROTOCOL_CONNECTION_LOST|SequelizeConnectionRefusedError|can't connect to (?:local )?MySQL server|could not connect to (?:the )?(?:PostgreSQL|Postgres|database) server|(?:PostgreSQL|Postgres|MySQL|MongoDB) connection (?:failed|refused)|psql: error: connection|password authentication failed for user|P1001: Can't reach database server)\b/i,
    category: 'data',
    severity: 'high',
    title: 'Database connection failed',
    rootCause: 'The application reported a database connection error ($1).',
    recommendation: 'Check the database connection settings and availability. For SQLite, also verify that the file and its parent directory are accessible to the service.',
    tags: ['database', 'postgres', 'mysql', 'sqlite', 'mongodb', 'prisma'],
  }, 'stderr', 'console', 'page_error'),
  ...forSources({
    id: 'mixed-content',
    match: /\b(?:Mixed Content:(?![^\r\n]{0,512}\bautomatically upgraded\b)|mixed content (?:was )?blocked\b|blocked (?:loading )?mixed (?:active )?content\b|ERR_MIXED_CONTENT\b)/i,
    category: 'config',
    severity: 'high',
    title: 'Browser blocked mixed content',
    rootCause: 'A secure page attempted to load an insecure resource.',
    recommendation: 'Serve the resource over HTTPS and update the URL used by the page.',
    tags: ['mixed-content', 'https', 'nextjs', 'vite'],
  }, 'console', 'page_error', 'network'),
  ...forSources({
    id: 'cors-rejection',
    match: /\b(?:blocked by CORS policy|CORS policy blocked|CORS request did not succeed|CORS error|CORS rejection|Cross-Origin Request Blocked|No ["']?Access-Control-Allow-Origin["']? header)\b/i,
    category: 'config',
    severity: 'high',
    title: 'Browser blocked a cross-origin request',
    rootCause: 'The browser rejected the cross-origin request under its CORS policy.',
    recommendation: 'Check the API CORS configuration for the page origin, request method, headers and preflight response.',
    tags: ['cors', 'express', 'fastify', 'nestjs', 'nextjs', 'vite'],
  }, 'console', 'page_error', 'network'),
  {
    id: 'api-auth-rejected',
    source: 'network',
    match: /^HTTP (401|403) \/(?:api|graphql)(?:\/|$)/i,
    category: 'auth',
    severity: 'high',
    title: 'API request was denied',
    rootCause: 'An API request used by the page returned HTTP $1.',
    recommendation: 'Check that the request carries the expected session or token and that the account can access the endpoint.',
    tags: ['auth', 'api', 'nextjs', 'express', 'nestjs'],
  },
  ...forSources({
    ...chunkLoadFailure,
    match: /\b(?:ChunkLoadError|Loading (?:CSS )?chunk [\w-]{1,128} failed|Failed to fetch dynamically imported module|error loading dynamically imported module)\b/i,
  }, 'page_error', 'console'),
  {
    ...chunkLoadFailure,
    source: 'network',
    match: /^HTTP 404 \/[^\r\n]*\.(?:[cm]?js|css)$/i,
  },
  ...forSources({
    id: 'hydration-mismatch',
    match: /\b(?:hydration (?:failed|mismatch)|text content does not match server-rendered HTML|text content did not match|a tree hydrated but some attributes|expected server HTML to contain a matching)\b/i,
    category: 'frontend',
    severity: 'medium',
    title: 'Server and client rendering did not match',
    rootCause: 'The first client render differed from the server-rendered HTML during hydration.',
    recommendation: 'Make the initial render deterministic and move browser-only reads or effects until after hydration.',
    tags: ['hydration', 'react', 'nextjs', 'react-router'],
  }, 'page_error', 'console', 'stderr'),
  ...forSources({
    id: 'econnrefused-backend',
    match: /\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED|fetch failed|failed to fetch)\b/i,
    category: 'backend',
    severity: 'high',
    title: 'Request could not reach the backend',
    rootCause: 'The request failed before a usable response reached the app.',
    recommendation: 'Check that the target service is running and that its configured URL and port are reachable.',
    tags: ['backend', 'econnrefused', 'fetch', 'nodejs', 'nextjs', 'express', 'vite'],
  }, 'network', 'stderr', 'page_error', 'console'),
  {
    id: 'unhandled-server-rejection',
    source: 'stderr',
    match: /\b(?:UnhandledPromiseRejection(?:Warning)?|Unhandled promise rejection|unhandledRejection|ERR_UNHANDLED_REJECTION)\b/i,
    category: 'backend',
    severity: 'high',
    title: 'Unhandled promise rejection on the server',
    rootCause: 'A server-side promise rejected without a rejection handler.',
    recommendation: 'Trace the rejection to the originating async operation and handle the error at the appropriate service boundary.',
    tags: ['promise', 'rejection', 'nodejs', 'express', 'fastify', 'nestjs', 'nextjs'],
  },
];

export const frameworkFailureNotes = [
  {
    stack: ['nextjs', 'react', 'react-router'],
    tags: ['hydration', 'hydration-mismatch'],
    text: 'React hydration needs identical initial output on the server and client. Check browser-only reads, time, locale and randomness.',
  },
  {
    stack: ['nextjs'],
    tags: ['env', 'missing-environment-variable'],
    text: 'Next.js inlines NEXT_PUBLIC_ variables into the client bundle at build time. Server-only variables belong in the service environment.',
  },
  {
    stack: ['vite'],
    tags: ['env', 'missing-environment-variable'],
    text: 'Vite exposes VITE_ variables through import.meta.env. Check the selected mode and restart or rebuild after changing env files.',
  },
  {
    stack: ['nextjs', 'vite', 'webpack'],
    tags: ['chunk', 'assets', 'chunk-load-failed'],
    text: 'Bundled assets often have build-specific filenames. Check that cached HTML references assets available in the current deployment.',
  },
  {
    stack: ['express', 'fastify', 'nestjs'],
    tags: ['cors', 'cors-rejection'],
    text: 'Check that server CORS middleware handles preflight requests and allows the exact frontend origin before authentication runs.',
  },
  {
    stack: ['nextjs', 'express', 'nestjs'],
    tags: ['auth', 'api-auth-rejected'],
    text: 'Compare credentials on the failed browser request with what the API middleware expects. Check cookie scope and expiry if it uses a session.',
  },
  {
    stack: ['nextjs', 'vite'],
    tags: ['mixed-content', 'https'],
    text: 'Check the scheme of the API URL in the client build and the TLS settings of any development proxy.',
  },
  {
    stack: ['nextjs', 'vite', 'express', 'fastify', 'nestjs', 'nodejs'],
    tags: ['port', 'port-in-use', 'backend', 'econnrefused', 'econnrefused-backend', 'fetch'],
    text: 'Compare the actual listening address with the frontend API base URL or dev proxy target.',
  },
  {
    stack: ['prisma', 'postgres', 'mysql', 'sqlite', 'mongodb'],
    tags: ['database', 'database-connection-failed'],
    text: 'Check the database address and credentials from the service process. For a file-backed database, check the resolved path and permissions.',
  },
  {
    stack: ['nodejs', 'express', 'fastify', 'nestjs', 'nextjs'],
    tags: ['promise', 'rejection', 'unhandled-server-rejection'],
    text: 'Look for async work that starts outside the request lifecycle or whose returned promise never reaches the framework error handler.',
  },
];
