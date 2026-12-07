// Response-header rules over the crawled main documents (SPEC §4.7): missing CSP,
// X-Content-Type-Options, frame protection, Referrer-Policy, HSTS (https only) and observed
// wildcard CORS with credentials. Placeholder until the implementation lands.
import type { HeaderPageInput, HeaderScanResult } from './types.js';

/** Checks every 2xx page with captured headers; one candidate per (rule, origin). */
export const scanSecurityHeaders: (pages: readonly HeaderPageInput[]) => HeaderScanResult = () => {
  throw new Error('not implemented');
};
