import type { Redactor } from '../security/redactor.js';

/**
 * Redacts every string in a JSON-like value as a whole (object keys included), returning a copy.
 * Used as the second redaction pass on everything a report or a history response carries
 * (SPEC §11.1); values were already redacted when they were produced.
 *
 * The traversal keeps key context: every string below a credential-like key (`password`,
 * `apiKey`, `session_token`, …) is masked whatever its content, and so is the `value` of a
 * `{ name, value }` pair (headers, cookies, form fields) whose name is credential-like. Numbers,
 * booleans and nulls keep their value, so counters such as `inputTokens` survive.
 */
export function redactValue<T>(value: T, redactor: Redactor): T {
  return walk(value, redactor, false) as T;
}

export const KEY_MASK = '[REDACTED:key]';

const SENSITIVE_PARTS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'apikey',
  'privatekey',
  'credential',
  'cookie',
  'authorization',
];
const SENSITIVE_NAMES = new Set([
  'pwd',
  'pass',
  'auth',
  'session',
  'sessionid',
  'sid',
  'jwt',
  'bearer',
]);
const PAIR_NAME_KEYS = ['name', 'key'];

/** Whether a property or field name marks its value as a credential. */
export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized.length === 0) return false;
  if (SENSITIVE_NAMES.has(normalized)) return true;
  if (normalized.endsWith('token')) return true;
  return SENSITIVE_PARTS.some((part) => normalized.includes(part));
}

function walk(value: unknown, redactor: Redactor, masked: boolean): unknown {
  if (typeof value === 'string') return masked ? KEY_MASK : redactor.redact(value);
  if (Array.isArray(value)) return value.map((item: unknown) => walk(item, redactor, masked));
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    const pairName = PAIR_NAME_KEYS.map((key) => (value as Record<string, unknown>)[key]).find(
      (name): name is string => typeof name === 'string',
    );
    const pairSensitive = pairName !== undefined && isSensitiveKey(pairName);
    const result: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      const sensitive = masked || isSensitiveKey(key) || (pairSensitive && key === 'value');
      result[redactor.redact(key)] = walk(item, redactor, sensitive);
    }
    return result;
  }
  return value;
}
