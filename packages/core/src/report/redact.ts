import type { Redactor } from '../security/redactor.js';

/**
 * Redacts every string in a JSON-like value as a whole (object keys included), returning a copy.
 * Used as the second redaction pass on everything a report or a history response carries
 * (SPEC §11.1); values were already redacted when they were produced.
 */
export function redactValue<T>(value: T, redactor: Redactor): T {
  return walk(value, redactor) as T;
}

function walk(value: unknown, redactor: Redactor): unknown {
  if (typeof value === 'string') return redactor.redact(value);
  if (Array.isArray(value)) return value.map((item: unknown) => walk(item, redactor));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[redactor.redact(key)] = walk(item, redactor);
    }
    return result;
  }
  return value;
}
