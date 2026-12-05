import type { OpenApiChecklistEntry } from '../engine/run-events';

/** The most operations Verdict reads from one document, and the most one approval may hold. */
export const MAX_OPENAPI_OPERATIONS = 2000;

/** Why an operation cannot run, as the checklist shows it (in warn). */
const INELIGIBLE: Record<string, string> = {
  not_get: 'not a GET operation',
  parameter_without_value: 'a required parameter has no example or default',
  unsupported_parameter: 'it uses a parameter style Verdict cannot fill',
  no_documented_2xx: 'the document lists no 2xx response',
  invalid_path: 'the path is not valid',
  schema_ref_too_long: 'its response schema is too deeply referenced',
};

export function ineligibleText(code: string): string {
  return INELIGIBLE[code] ?? code.replaceAll('_', ' ');
}

/** GET operations: eligible ones and those that cannot run. Non-GET ones are only counted. */
export function isGet(entry: OpenApiChecklistEntry): boolean {
  return entry.method.toUpperCase() === 'GET' && entry.ineligible !== 'not_get';
}

export interface ChecklistCounts {
  /** GET operations an `api_get` spec can be built for. */
  eligible: number;
  /** GET operations that cannot run (listed disabled with the reason). */
  cannotRun: number;
  /** POST, PUT, DELETE …: never called, never listed. */
  nonGet: number;
}

export function checklistCounts(checklist: readonly OpenApiChecklistEntry[]): ChecklistCounts {
  const counts: ChecklistCounts = { eligible: 0, cannotRun: 0, nonGet: 0 };
  for (const entry of checklist) {
    if (!isGet(entry)) counts.nonGet += 1;
    else if (entry.ineligible === null) counts.eligible += 1;
    else counts.cannotRun += 1;
  }
  return counts;
}

/** The rows the dialog lists: GET operations only, eligible first, in document order. */
export function listedOperations(
  checklist: readonly OpenApiChecklistEntry[],
): OpenApiChecklistEntry[] {
  const gets = checklist.filter(isGet);
  return [
    ...gets.filter((entry) => entry.ineligible === null),
    ...gets.filter((entry) => entry.ineligible !== null),
  ];
}

/** Pre-checked keys: eligible GET operations that need no parameter values (SPEC §9.4). */
export function defaultSelection(checklist: readonly OpenApiChecklistEntry[]): Set<string> {
  return new Set(
    checklist
      .filter((entry) => isGet(entry) && entry.ineligible === null && entry.defaultChecked)
      .map((entry) => entry.key),
  );
}

export type SelectPreset = 'parameterless' | 'all' | 'none';

/** The selection a toolbar preset gives; it never includes an operation that cannot run. */
export function presetSelection(
  checklist: readonly OpenApiChecklistEntry[],
  preset: SelectPreset,
): Set<string> {
  if (preset === 'none') return new Set();
  return new Set(
    checklist
      .filter(
        (entry) =>
          isGet(entry) && entry.ineligible === null && (preset === 'all' || !entry.hasParameters),
      )
      .map((entry) => entry.key),
  );
}

/** Rows whose path or operation id contains the query (case-insensitive). */
export function filterOperations(
  entries: readonly OpenApiChecklistEntry[],
  query: string,
): OpenApiChecklistEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...entries];
  return entries.filter(
    (entry) =>
      entry.path.toLowerCase().includes(needle) ||
      (entry.operationId?.toLowerCase().includes(needle) ?? false),
  );
}

/** A path split into literal text and `{param}` segments, for the accent highlight. */
export function pathParts(path: string): { text: string; param: boolean }[] {
  const parts: { text: string; param: boolean }[] = [];
  const pattern = /\{[^}/]+\}/g;
  let last = 0;
  for (const match of path.matchAll(pattern)) {
    const index = match.index;
    if (index > last) parts.push({ text: path.slice(last, index), param: false });
    parts.push({ text: match[0], param: true });
    last = index + match[0].length;
  }
  if (last < path.length) parts.push({ text: path.slice(last), param: false });
  return parts;
}

/** The answer: checked keys in checklist order, only eligible GET operations, at most the cap. */
export function approvedKeys(
  checklist: readonly OpenApiChecklistEntry[],
  selected: ReadonlySet<string>,
): string[] {
  return checklist
    .filter((entry) => isGet(entry) && entry.ineligible === null && selected.has(entry.key))
    .map((entry) => entry.key)
    .slice(0, MAX_OPENAPI_OPERATIONS);
}
