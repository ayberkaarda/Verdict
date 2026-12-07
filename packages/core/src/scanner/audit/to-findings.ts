// Advisories → scanner candidates (SPEC §11.3). One candidate per advisory and package: ruleId
// `deps.advisory:<id>`, target `<lockfile>#<package>`, deterministic with confidence 1. The output
// is a pure function of the advisories, so the same report always yields the same candidates.

import type { AuditPackageManager } from '@verdict/shared';
import type { AuditAdvisory, PlainScanCandidate } from '../types.js';
import { validAdvisoryId } from './advisory-id.js';

/** Target of an advisory candidate: the lockfile plus the affected package. */
export function advisoryTarget(lockfile: string, packageName: string): string {
  return `${lockfile}#${packageName}`;
}

function cap(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Candidates for advisories found in `lockfile` (workspace-relative, `/` separators). */
export function advisoriesToCandidates(
  advisories: readonly AuditAdvisory[],
  lockfile: string,
  packageManager: AuditPackageManager,
): PlainScanCandidate[] {
  const seen = new Set<string>();
  const candidates: PlainScanCandidate[] = [];
  for (const advisory of advisories) {
    if (!validAdvisoryId(advisory.id)) continue;
    const ruleId = `deps.advisory:${advisory.id}`;
    const target = advisoryTarget(lockfile, advisory.packageName);
    const key = `${ruleId}\n${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const where = `${advisory.packageName} ${advisory.vulnerableRange}`;
    candidates.push({
      kind: 'audit',
      ruleId,
      target,
      severity: advisory.severity,
      confidence: 1,
      verification: 'deterministic',
      title: cap(`Vulnerable dependency ${advisory.packageName}: ${advisory.title}`, 200),
      hypothesis: cap(
        `${packageManager} audit reports ${advisory.id} for ${where} in ${lockfile}: ` +
          `${advisory.title}.${advisory.url === null ? '' : ` Advisory: ${advisory.url}`}`,
        600,
      ),
      recommendation: cap(
        `Upgrade ${advisory.packageName} (directly or through the package that depends on it) ` +
          `to a version outside ${advisory.vulnerableRange}, or remove it; ` +
          `"${packageManager} audit" lists the available fixes.`,
        600,
      ),
      observations: [
        {
          text: cap(`${where}: ${advisory.title} (${advisory.id})`, 300),
          evidenceIds: [`source:${lockfile}:1`],
        },
      ],
      locations: [{ path: lockfile, line: 1, column: 1 }],
    });
  }
  return candidates.sort(
    (a, b) => a.target.localeCompare(b.target, 'en') || a.ruleId.localeCompare(b.ruleId, 'en'),
  );
}
