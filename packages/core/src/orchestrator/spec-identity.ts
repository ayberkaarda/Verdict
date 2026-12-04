// The identity of a spec for admission (SPEC §3.4): its slug, and its steps in a normalised form,
// so a spec that comes back under another slug with the same steps is still recognised. Steps
// are normalised the way the SpecValidator compares them: parsed through the step schema (fixed
// field order and defaults) with `goto` paths reduced to path, query and hash.

import { StepSchema, type Step } from '@verdict/shared';

export function stepsIdentity(steps: readonly Step[]): string | null {
  try {
    return JSON.stringify(
      steps.map((step) => {
        const parsed = StepSchema.parse(step);
        if (parsed.action !== 'goto') return parsed;
        const url = new URL(parsed.path, 'http://localhost');
        return { ...parsed, path: `${url.pathname}${url.search}${url.hash}` };
      }),
    );
  } catch {
    return null;
  }
}

/** Slugs and step identities that a run must not admit again. */
export class BlockedIdentities {
  private readonly slugs = new Set<string>();
  private readonly steps = new Set<string>();

  add(slug: string, steps: readonly Step[]): void {
    this.slugs.add(slug);
    const key = stepsIdentity(steps);
    if (key !== null) this.steps.add(key);
  }

  has(slug: string, steps: readonly Step[]): boolean {
    if (this.slugs.has(slug)) return true;
    const key = stepsIdentity(steps);
    return key !== null && this.steps.has(key);
  }
}
