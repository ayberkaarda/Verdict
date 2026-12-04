import { AxeBuilder } from '@axe-core/playwright';
import type { AxeImpact, AxeStatus, AxeViolation } from '@verdict/shared';
import type { Page } from 'playwright';

// axe scan of a crawled page (SPEC §3.2). Only rule ids, impacts and node counts are kept: rule
// metadata is static and node HTML would carry page text.

export interface AxeSummary {
  /** `ok` when the scan ran, `failed` when axe threw (CSP, navigation during the scan, ...). */
  readonly status: AxeStatus;
  readonly scanSucceeded: boolean;
  readonly violations: AxeViolation[];
  readonly byImpact: Readonly<Record<AxeImpact, number>>;
}

const IMPACTS: readonly AxeImpact[] = ['minor', 'moderate', 'serious', 'critical'];

function emptyCounts(): Record<AxeImpact, number> {
  return { minor: 0, moderate: 0, serious: 0, critical: 0 };
}

function asImpact(value: string | null | undefined): AxeImpact {
  return IMPACTS.find((impact) => impact === value) ?? 'minor';
}

export const SKIPPED_AXE: AxeSummary = {
  status: 'skipped',
  scanSucceeded: false,
  violations: [],
  byImpact: emptyCounts(),
};

export async function runAxe(page: Page): Promise<AxeSummary> {
  try {
    const results = await new AxeBuilder({ page }).analyze();
    const byImpact = emptyCounts();
    const violations: AxeViolation[] = results.violations.map((violation) => {
      const impact = asImpact(violation.impact);
      byImpact[impact] += 1;
      return { ruleId: violation.id, impact, nodes: violation.nodes.length };
    });
    return { status: 'ok', scanSucceeded: true, violations, byImpact };
  } catch {
    return { status: 'failed', scanSucceeded: false, violations: [], byImpact: emptyCounts() };
  }
}
