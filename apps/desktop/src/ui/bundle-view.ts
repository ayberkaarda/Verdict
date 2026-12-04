/**
 * Pure display rules for the failure bundle (SPEC §8.6): DSL steps and locators in readable form,
 * the step timeline (✓✓✓✗ with healed steps), evidence labels, observation kinds and source
 * locations. Everything here returns plain strings; the screens render them as text.
 */
import type {
  BundleLocation,
  BundleLocations,
  EvidenceIndexEntry,
  EvidenceKind,
  FailureBundle,
  FindingInfo,
} from '../engine/history-types';

type FindingObservation = FindingInfo['observations'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): string {
  return typeof value === 'number' ? String(value) : '';
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A string literal as Playwright code shows it: single quotes, escaped. */
function quote(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** A DSL locator (SPEC §5) as Playwright-style code; anything unknown as compact JSON. */
export function formatLocator(locator: unknown): string {
  if (typeof locator === 'string') {
    return locator;
  }
  if (!isRecord(locator)) {
    return 'unknown locator';
  }
  switch (locator['by']) {
    case 'role': {
      const role = str(locator['role']) ?? 'unknown';
      const name = str(locator['name']);
      return name === undefined
        ? `getByRole(${quote(role)})`
        : `getByRole(${quote(role)}, { name: ${quote(name)} })`;
    }
    case 'label':
      return `getByLabel(${quote(str(locator['text']) ?? '')})`;
    case 'placeholder':
      return `getByPlaceholder(${quote(str(locator['text']) ?? '')})`;
    case 'text':
      return `getByText(${quote(str(locator['text']) ?? '')})`;
    case 'testid':
      return `getByTestId(${quote(str(locator['id']) ?? '')})`;
    default:
      return JSON.stringify(locator);
  }
}

export interface StepText {
  /** Short verb: `goto`, `click`, `fill`, `expect`, … */
  verb: string;
  /** Locator, path or assertion. */
  target: string;
  /** Typed value, for `fill` and `select`. */
  value: string | null;
}

/** A DSL step in readable form. Unknown steps show their action and nothing else. */
export function describeStep(step: unknown, fallbackAction = 'step'): StepText {
  if (!isRecord(step)) {
    return { verb: fallbackAction, target: '', value: null };
  }
  const action = str(step['action']) ?? fallbackAction;
  const target = step['target'];
  switch (action) {
    case 'goto':
      return { verb: 'goto', target: str(step['path']) ?? '', value: null };
    case 'click':
      return { verb: 'click', target: formatLocator(target), value: null };
    case 'fill':
    case 'select':
      return { verb: action, target: formatLocator(target), value: str(step['value']) ?? null };
    case 'press':
      return { verb: 'press', target: str(step['key']) ?? '', value: null };
    case 'wait_for_url':
      return { verb: 'wait', target: `url ${str(step['pattern']) ?? ''}`, value: null };
    case 'expect_url':
      return {
        verb: 'expect',
        target: `toHaveURL(${quote(str(step['pattern']) ?? '')})`,
        value: null,
      };
    case 'expect_visible':
      return { verb: 'expect', target: `${formatLocator(target)} toBeVisible()`, value: null };
    case 'expect_text':
      return {
        verb: 'expect',
        target: `${formatLocator(target)} toHaveText(${quote(str(step['text']) ?? '')})`,
        value: null,
      };
    case 'expect_document_status': {
      const min = typeof step['min'] === 'number' ? step['min'] : 200;
      const max = typeof step['max'] === 'number' ? step['max'] : 299;
      return {
        verb: 'expect',
        target: `document status ${String(min)}–${String(max)}`,
        value: null,
      };
    }
    case 'expect_no_page_errors':
      return { verb: 'expect', target: 'no page errors', value: null };
    case 'expect_no_console_errors':
      return { verb: 'expect', target: 'no console errors', value: null };
    case 'expect_no_server_errors':
      return { verb: 'expect', target: 'no server errors', value: null };
    case 'expect_response':
      return {
        verb: 'expect',
        target: `response ${str(step['urlPattern']) ?? ''} ${num(step['status'])}`.trim(),
        value: null,
      };
    case 'api_get':
      return {
        verb: 'GET',
        target: `${str(step['path']) ?? ''} → ${num(step['expectStatus'])}`,
        value: null,
      };
    default:
      return {
        verb: action,
        target: typeof target === 'undefined' ? '' : formatLocator(target),
        value: null,
      };
  }
}

export interface HealStep {
  stepIndex: number;
  oldLocator: string;
  newLocator: string;
  matched: string[];
}

function readHealStep(value: unknown): HealStep | undefined {
  if (!isRecord(value) || typeof value['stepIndex'] !== 'number') {
    return undefined;
  }
  const matched = Array.isArray(value['matched'])
    ? value['matched'].filter((item): item is string => typeof item === 'string')
    : [];
  return {
    stepIndex: value['stepIndex'],
    oldLocator: formatLocator(value['oldLocator']),
    newLocator: formatLocator(value['newLocator']),
    matched,
  };
}

/** `heal_json` as one step, a list of steps or `{ steps }`; anything else is no heal. */
export function readHealSteps(heal: unknown): HealStep[] {
  const list = Array.isArray(heal)
    ? heal
    : isRecord(heal) && Array.isArray(heal['steps'])
      ? heal['steps']
      : [heal];
  return list.map(readHealStep).filter((step): step is HealStep => step !== undefined);
}

export type TimelineStatus = 'passed' | 'failed' | 'healed' | 'not_run';

export interface TimelineStep extends StepText {
  index: number;
  status: TimelineStatus;
  durationMs: number | null;
  /** For a healed step: the locator that no longer matched. */
  healedFrom: string | null;
  error: string | null;
}

/**
 * The step timeline: one row per spec step with its outcome, duration and, for the failing step,
 * the error. A healed step shows the locator that ran and the one it replaced. With two attempts
 * (flaky) the last attempt's outcome counts.
 */
export function buildTimeline(bundle: FailureBundle): TimelineStep[] {
  const after = new Map<number, { ok: boolean | null; durationMs: number | null }>();
  for (const entry of bundle.actionHistory) {
    if (entry.phase === 'after') {
      after.set(entry.stepIndex, { ok: entry.ok, durationMs: entry.durationMs });
    }
  }
  const heals = new Map(readHealSteps(bundle.result.heal).map((step) => [step.stepIndex, step]));
  const failing = bundle.failingStep?.index ?? bundle.result.failedStepIndex;
  const finalStatus = bundle.result.status;
  const failed = finalStatus === 'failed' || finalStatus === 'timeout';

  return bundle.spec.steps.map((step) => {
    const text = describeStep(step.step, step.action);
    const heal = heals.get(step.index);
    const recorded = after.get(step.index);
    let status: TimelineStatus;
    if (failed && failing !== null && step.index === failing) {
      status = 'failed';
    } else if (failed && failing !== null && step.index > failing) {
      status = 'not_run';
    } else if (heal !== undefined) {
      status = 'healed';
    } else if (recorded?.ok === false) {
      status = 'failed';
    } else if (recorded === undefined && failed) {
      status = 'not_run';
    } else {
      status = 'passed';
    }
    const error =
      status === 'failed'
        ? ((bundle.failingStep?.index === step.index ? bundle.failingStep.error : null) ??
          bundle.result.errorMessage)
        : null;
    return {
      ...text,
      target: heal === undefined ? text.target : heal.newLocator,
      index: step.index,
      status,
      durationMs: recorded?.durationMs ?? null,
      healedFrom: heal?.oldLocator ?? null,
      error,
    };
  });
}

/** "7 passed · 1 healed · 1 failed" (and "1 not run"). */
export function timelineSummary(steps: readonly TimelineStep[]): string {
  const count = (status: TimelineStatus) => steps.filter((step) => step.status === status).length;
  const parts = [
    [count('passed'), 'passed'],
    [count('healed'), 'healed'],
    [count('failed'), 'failed'],
    [count('not_run'), 'not run'],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${String(n)} ${word}`)
    .join(' · ');
}

const KIND_LABEL: Record<EvidenceKind, string> = {
  screenshot: 'screenshot',
  aria_snapshot: 'ARIA snapshot',
  console: 'console',
  page_error: 'page error',
  http_response: 'network',
  transport_failure: 'network failure',
  stderr: 'service log',
  stack: 'stack',
  visual_diff: 'visual diff',
};

export function evidenceKindLabel(kind: EvidenceKind): string {
  return KIND_LABEL[kind];
}

/** The file name without folders and extension: `results/r1/api-stderr.log` → `api-stderr`. */
function shortName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** A compact evidence name for chips and lists. */
export function evidenceLabel(entry: EvidenceIndexEntry): string {
  return entry.name === null || entry.name === '' ? KIND_LABEL[entry.kind] : shortName(entry.name);
}

/** Section label of an observation, from the kind of the first evidence it cites. */
export function observationKind(
  observation: FindingObservation,
  index: ReadonlyMap<string, EvidenceIndexEntry>,
): string {
  for (const id of observation.evidenceIds) {
    const entry = index.get(id);
    if (entry !== undefined) {
      switch (entry.kind) {
        case 'http_response':
        case 'transport_failure':
          return 'Network';
        case 'stderr':
          return 'Service log';
        case 'console':
          return 'Console';
        case 'page_error':
          return 'Page error';
        case 'stack':
          return 'Stack';
        case 'screenshot':
        case 'aria_snapshot':
        case 'visual_diff':
          return 'Page';
      }
    }
  }
  return 'Observation';
}

/** Log-like observations (console, stderr, stacks) read better in mono. */
export function observationIsLog(
  observation: FindingObservation,
  index: ReadonlyMap<string, EvidenceIndexEntry>,
): boolean {
  const kind = index.get(observation.evidenceIds[0] ?? '')?.kind;
  return kind === 'stderr' || kind === 'console' || kind === 'page_error' || kind === 'stack';
}

/** `file:line:column`. */
export function locationText(location: Pick<BundleLocation, 'file' | 'line' | 'column'>): string {
  return `${location.file}:${String(location.line)}:${String(location.column)}`;
}

/** Every mapped location as `file:line:column`, or "location unknown". */
export function locationsText(locations: BundleLocations): string[] {
  return locations.status === 'mapped' ? locations.items.map(locationText) : ['location unknown'];
}

/** Locations an observation is about: those mapped from the evidence it cites first. */
export function observationLocations(
  observation: FindingObservation,
  locations: BundleLocations,
): BundleLocation[] {
  if (locations.status !== 'mapped') {
    return [];
  }
  const first = observation.evidenceIds[0];
  return locations.items.filter((item) => item.evidenceId !== null && item.evidenceId === first);
}

/** The spec group of a title: `Checkout › place order as guest` → `Checkout`. */
export function titleGroup(title: string): string | null {
  const index = title.indexOf(' › ');
  return index > 0 ? title.slice(0, index) : null;
}
