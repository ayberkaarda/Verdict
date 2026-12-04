import {
  AriaRoleSchema,
  LocatorSchema,
  type Locator as DslLocator,
  type Step,
  type TestSpec,
} from '@verdict/shared';
import type { Locator, Page } from 'playwright';
import type { Redactor } from '../security/index.js';
import {
  captureFingerprint,
  isExactIdentifier,
  normalizeText,
  sameIdentifier,
  textSimilarity,
  type ElementFingerprint,
  type IdentifierField,
} from './fingerprint.js';
import { buildLocator, describeLocator, hasExactVariant, locatorText } from './locators.js';
import type { HealIdentifier } from '../memory/types.js';

// Self-heal (SPEC §9.2). Healing needs something that survived the change, so it starts from the
// last passing fingerprint of the step, never from the failing locator alone. Candidates are the
// visible elements with the fingerprint's ARIA role (and input type). A candidate qualifies when
// it agrees with the fingerprint on an identifier the failing locator did not use: an exact test
// id, input name or placeholder, or a label or accessible name at least HEAL_SIMILARITY alike
// together with the same nearby heading. Exactly one qualifying element is healed; none or several
// mean "locator update needed". Every candidate is examined: a page with more than
// MAX_HEAL_CANDIDATES of them, or a candidate whose fingerprint cannot be read, is refused rather
// than judged on a partial scan. Identifiers are compared on their full text (see `digests` in
// fingerprint.ts), never on a redacted or cut display text. The stored spec is never changed: the
// result carries the proposal.

/** Minimum label / accessible-name similarity (see `textSimilarity`). */
export const HEAL_SIMILARITY = 0.8;
/** Visible role-compatible elements a heal may examine; more refuses the heal. */
export const MAX_HEAL_CANDIDATES = 200;
/** Candidates listed in a "locator update needed" note. */
const MAX_LISTED = 10;

/** A healed step: the proposal for a new spec revision (`heal_json`, `pending_heal_json`). */
export interface HealRecord {
  readonly stepIndex: number;
  readonly oldLocator: DslLocator;
  readonly newLocator: DslLocator;
  /** Identifiers the healed element shares with the last passing fingerprint. */
  readonly matched: HealIdentifier[];
}

export interface HealCandidate {
  readonly fingerprint: ElementFingerprint;
  readonly matched: HealIdentifier[];
  /** Whether it qualified on its own (a surviving identifier). */
  readonly qualified: boolean;
}

export type LocatorUpdateReason =
  /** No role-compatible element shares a surviving identifier with the fingerprint. */
  | 'no_surviving_identifier'
  /** More than one element qualified. */
  | 'ambiguous'
  /** One element qualified, but no DSL locator names it uniquely. */
  | 'no_unique_locator'
  /** The fingerprint has no usable ARIA role. */
  | 'no_role'
  /** More role-compatible elements than MAX_HEAL_CANDIDATES: uniqueness cannot be established. */
  | 'too_many_candidates'
  /** A candidate's fingerprint could not be read, so the scan is incomplete. */
  | 'incomplete_scan';

/** Why a step was not healed; the runner reports it as "locator update needed". */
export interface LocatorUpdateNote {
  readonly stepIndex: number;
  /** Redacted description of the failing locator. */
  readonly locator: string;
  readonly reason: LocatorUpdateReason;
  readonly fingerprint: ElementFingerprint;
  readonly candidates: HealCandidate[];
}

export type HealOutcome =
  | { readonly ok: true; readonly record: HealRecord }
  | { readonly ok: false; readonly note: LocatorUpdateNote };

const REASON_TEXT: Record<LocatorUpdateReason, string> = {
  no_surviving_identifier: 'no element shares a surviving identifier with the last passing run',
  ambiguous: 'more than one element matches the last passing run',
  no_unique_locator: 'no locator names the matching element uniquely',
  no_role: 'the last passing run recorded no ARIA role',
  too_many_candidates: 'too many similar elements to tell them apart',
  incomplete_scan: 'not every similar element could be examined',
};

export function describeLocatorUpdate(note: LocatorUpdateNote): string {
  return `locator update needed (${REASON_TEXT[note.reason]})`;
}

/** Fingerprint fields the failing locator relied on; they cannot vouch for a candidate. */
function changedIdentifiers(
  target: DslLocator,
  fingerprint: ElementFingerprint,
): Set<HealIdentifier> {
  const changed = new Set<HealIdentifier>();
  switch (target.by) {
    case 'role':
    case 'text':
      changed.add('name');
      break;
    case 'label':
      changed.add('label');
      break;
    case 'placeholder':
      changed.add('placeholder');
      break;
    case 'testid':
      changed.add('testId');
      break;
  }
  // A field that carried the same text (an input's name derived from its label) changed with it.
  const old = normalizeText(locatorText(target))?.toLowerCase();
  if (old !== undefined) {
    const same = (value: string | null): boolean => normalizeText(value)?.toLowerCase() === old;
    if (same(fingerprint.name)) changed.add('name');
    if (same(fingerprint.label)) changed.add('label');
    if (same(fingerprint.placeholder)) changed.add('placeholder');
    if (same(fingerprint.testId)) changed.add('testId');
  }
  return changed;
}

/**
 * Label / name similarity. Equal full texts are alike; otherwise both display texts must be
 * exact (a cut or redacted text says nothing about how alike the full texts are).
 */
function similar(
  old: ElementFingerprint,
  found: ElementFingerprint,
  field: IdentifierField & ('label' | 'name'),
): boolean {
  if (sameIdentifier(old, found, field)) return true;
  if (!isExactIdentifier(old, field) || !isExactIdentifier(found, field)) return false;
  return textSimilarity(old[field], found[field]) >= HEAL_SIMILARITY;
}

function matchedIdentifiers(old: ElementFingerprint, found: ElementFingerprint): HealIdentifier[] {
  const matched: HealIdentifier[] = [];
  if (sameIdentifier(old, found, 'testId')) matched.push('testId');
  if (sameIdentifier(old, found, 'inputName')) matched.push('inputName');
  if (sameIdentifier(old, found, 'placeholder')) matched.push('placeholder');
  if (similar(old, found, 'label')) matched.push('label');
  if (similar(old, found, 'name')) matched.push('name');
  if (sameIdentifier(old, found, 'nearbyText')) matched.push('nearbyText');
  return matched;
}

const STRONG: readonly HealIdentifier[] = ['testId', 'inputName', 'placeholder'];
const SIMILAR: readonly HealIdentifier[] = ['label', 'name'];

function qualifies(
  matched: readonly HealIdentifier[],
  changed: ReadonlySet<HealIdentifier>,
): boolean {
  const surviving = matched.filter((id) => !changed.has(id));
  if (surviving.some((id) => STRONG.includes(id))) return true;
  return surviving.includes('nearbyText') && surviving.some((id) => SIMILAR.includes(id));
}

/** Locators that could name `found`, the failing locator's own kind first. */
function proposals(
  target: DslLocator,
  role: DslLocator & { by: 'role' },
  found: ElementFingerprint,
  matched: readonly HealIdentifier[],
): DslLocator[] {
  const list: DslLocator[] = [];
  const add = (locator: DslLocator | null): void => {
    if (locator !== null) list.push(locator);
  };
  const byKind = (kind: DslLocator['by'] | HealIdentifier): DslLocator | null => {
    // A cut or redacted text cannot name the element.
    const exact = (field: IdentifierField): boolean => isExactIdentifier(found, field);
    switch (kind) {
      case 'role':
      case 'name':
        return found.name === null || !exact('name') ? null : { ...role, name: found.name };
      case 'label':
        return found.label === null || !exact('label') ? null : { by: 'label', text: found.label };
      case 'placeholder':
        return found.placeholder === null || !exact('placeholder')
          ? null
          : { by: 'placeholder', text: found.placeholder };
      case 'testid':
      case 'testId':
        return found.testId === null || !exact('testId')
          ? null
          : { by: 'testid', id: found.testId };
      default:
        return null;
    }
  };
  add(byKind(target.by));
  for (const id of matched) add(byKind(id));
  return list;
}

function sameLocator(a: DslLocator, b: DslLocator): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The visible elements `locator` names when exactly one is left (an exact variant may narrow). */
async function unique(page: Page, locator: DslLocator): Promise<Locator | null> {
  const loose = buildLocator(page, locator).filter({ visible: true });
  if ((await loose.count()) === 1) return loose;
  if (!hasExactVariant(locator)) return null;
  const exact = buildLocator(page, locator, true).filter({ visible: true });
  return (await exact.count()) === 1 ? exact : null;
}

/** Whether `a` and `b` resolve to the same element; `false` when either went away. */
async function sameElement(a: Locator, b: Locator, timeout: number): Promise<boolean> {
  try {
    const handle = await b.elementHandle({ timeout });
    try {
      return await a.evaluate((left: unknown, right: unknown) => left === right, handle, {
        timeout,
      });
    } finally {
      await handle.dispose();
    }
  } catch {
    return false;
  }
}

/** Time left until `deadline`, at least 1 ms. */
function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

/**
 * Tries to heal step `stepIndex`, whose locator `target` matched no visible element, from the
 * last passing `fingerprint` of that step. Never changes the spec.
 */
export async function attemptHeal(
  page: Page,
  stepIndex: number,
  target: DslLocator,
  fingerprint: ElementFingerprint,
  redactor: Redactor,
  deadline: number,
): Promise<HealOutcome> {
  const refuse = (reason: LocatorUpdateReason, candidates: HealCandidate[] = []): HealOutcome => ({
    ok: false,
    note: {
      stepIndex,
      locator: redactor.redact(describeLocator(target)),
      reason,
      fingerprint,
      candidates: candidates.slice(0, MAX_LISTED),
    },
  });
  const role = AriaRoleSchema.safeParse(fingerprint.role);
  if (!role.success) return refuse('no_role');
  const roleLocator = { by: 'role', role: role.data } as const;

  const changed = changedIdentifiers(target, fingerprint);
  const all = buildLocator(page, roleLocator).filter({ visible: true });
  // Uniqueness is decided over every candidate on the page, never over a prefix of them.
  const count = await all.count();
  if (count > MAX_HEAL_CANDIDATES) return refuse('too_many_candidates');
  const candidates: HealCandidate[] = [];
  const qualifying: Locator[] = [];
  for (let index = 0; index < count; index += 1) {
    const element = all.nth(index);
    const found = await captureFingerprint(element, redactor, remaining(deadline));
    if (found === null) return refuse('incomplete_scan', candidates);
    if (found.role !== fingerprint.role) continue;
    if (fingerprint.inputType !== null && found.inputType !== fingerprint.inputType) continue;
    const matched = matchedIdentifiers(fingerprint, found);
    const qualified = qualifies(matched, changed);
    candidates.push({ fingerprint: found, matched, qualified });
    if (qualified) qualifying.push(element);
  }
  // Qualified candidates are listed first.
  candidates.sort((a, b) => Number(b.qualified) - Number(a.qualified));
  const [chosen] = qualifying;
  if (chosen === undefined) return refuse('no_surviving_identifier', candidates);
  if (qualifying.length > 1) return refuse('ambiguous', candidates);
  const best = candidates[0];
  if (best === undefined) return refuse('no_surviving_identifier', candidates);

  for (const proposal of proposals(target, roleLocator, best.fingerprint, best.matched)) {
    if (sameLocator(proposal, target) || !LocatorSchema.safeParse(proposal).success) continue;
    // A proposal the redactor would change cannot be stored faithfully.
    if (redactor.redact(locatorText(proposal)) !== locatorText(proposal)) continue;
    const resolved = await unique(page, proposal);
    if (resolved === null || !(await sameElement(resolved, chosen, remaining(deadline)))) continue;
    return {
      ok: true,
      record: { stepIndex, oldLocator: target, newLocator: proposal, matched: best.matched },
    };
  }
  return refuse('no_unique_locator', candidates);
}

function withTarget(step: Step, target: DslLocator): Step {
  return 'target' in step ? { ...step, target } : step;
}

/**
 * A copy of `spec` with every healed locator replaced: the proposed next revision (for
 * `pending_heal_json`, or a new revision of a spec created in the same run). `spec` is untouched.
 */
export function healedSpec(spec: TestSpec, heals: readonly HealRecord[]): TestSpec {
  const byStep = new Map(heals.map((heal) => [heal.stepIndex, heal.newLocator]));
  return {
    ...spec,
    steps: spec.steps.map((step, index) => {
      const target = byStep.get(index);
      return target === undefined ? step : withTarget(step, target);
    }),
  };
}
