// SAST over the project folder (SPEC §4.7): a read-only walk through PathPolicy, parsing in a
// worker. Placeholder until the implementation lands; the signatures are final.
import type { SastInput, SastLimits, SastResult } from '../types.js';

/** Default walk limits (SPEC §4.7). */
export const SAST_LIMITS: SastLimits = Object.freeze({
  maxFiles: 10_000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  maxDepth: 20,
  ignoreDirs: Object.freeze([
    'node_modules',
    '.git',
    'dist',
    'build',
    'out',
    '.next',
    '.nuxt',
    '.svelte-kit',
    '.turbo',
    '.cache',
    '.vercel',
    'coverage',
    'vendor',
    'target',
  ]),
});

/** Walks the project folder and returns the SAST candidates. */
export const runSast: (input: SastInput) => Promise<SastResult> = () =>
  Promise.reject(new Error('not implemented'));
