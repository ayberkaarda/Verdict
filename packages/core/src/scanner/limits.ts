import type { ScanCandidate } from './types.js';

export const MAX_SCAN_CANDIDATES = 2_000;
/**
 * Hard-coded literals the SAST walk may add to the run redactor. Past these bounds a literal is
 * not registered and SAST is `incomplete`; the bounds keep the redactor's matcher small while
 * leaving room for real keys (a PEM block of an 8192-bit RSA key is about 6.5 KB).
 */
export const MAX_SAST_SECRETS = 1_000;
export const MAX_SECRET_LENGTH = 16_384;
export const MAX_SAST_SECRET_BYTES = 1024 * 1024;

export const SEVERITY_RANK = {
  critical: 3,
  high: 2,
  medium: 1,
  low: 0,
} as const satisfies Readonly<Record<ScanCandidate['severity'], number>>;

/** Returns false when a new literal could not be registered within the budget. */
export function registerSecret(values: Set<string>, value: string, maxCount: number): boolean {
  if (value.length === 0 || value.length > MAX_SECRET_LENGTH) return false;
  if (values.has(value)) return true;
  if (values.size >= maxCount) return false;
  let total = value.length;
  for (const known of values) total += known.length;
  if (total > MAX_SAST_SECRET_BYTES) return false;
  values.add(value);
  return true;
}

/** Bounded pair dedupe, retaining more severe findings first when the buffer fills. */
export class CandidateBuffer {
  private readonly entries = new Map<string, ScanCandidate>();
  private readonly bySeverity = [
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
  ] as const;
  limitHit = false;

  add(candidate: ScanCandidate): void {
    const key = JSON.stringify([candidate.ruleId, candidate.target]);
    if (this.entries.has(key)) return;
    const rank = SEVERITY_RANK[candidate.severity];
    if (this.entries.size === MAX_SCAN_CANDIDATES) {
      this.limitHit = true;
      const weakest = this.bySeverity.findIndex((keys) => keys.size > 0);
      if (weakest < 0 || weakest >= rank) return;
      const bucket = this.bySeverity[weakest];
      if (bucket === undefined) return;
      const evicted = bucket.values().next().value;
      if (evicted === undefined) return;
      bucket.delete(evicted);
      this.entries.delete(evicted);
    }
    this.entries.set(key, candidate);
    this.bySeverity[rank].add(key);
  }

  values(): IterableIterator<ScanCandidate> {
    return this.entries.values();
  }
}
