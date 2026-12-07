// Parsers for `<pm> audit --json` output (SPEC §11.3): npm 7+ (report version 2), the legacy
// `advisories` map (npm 6 and pnpm) and Yarn classic NDJSON. Info-level advisories are dropped and
// `moderate` becomes `medium`. The output is untrusted text: every field is type-checked, strings
// are capped, and anything unrecognisable fails the audit instead of passing silently.

import type { AuditPackageManager, Severity } from '@verdict/shared';
import type { AuditAdvisory } from '../types.js';
import { validAdvisoryId } from './advisory-id.js';

export type AuditParseResult =
  | { readonly ok: true; readonly advisories: readonly AuditAdvisory[] }
  | { readonly ok: false; readonly message: string };

const MAX_TEXT = 300;
const MAX_ADVISORIES = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex -- control characters are stripped from report text
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (clean === '') return null;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** `critical | high | moderate | low` (and `medium`); `info` and unknown values are dropped. */
export function mapSeverity(value: unknown): Severity | null {
  switch (typeof value === 'string' ? value.toLowerCase() : null) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'high';
    case 'moderate':
    case 'medium':
      return 'medium';
    case 'low':
      return 'low';
    default:
      return null;
  }
}

function ghsaFromUrl(url: string | null): string | null {
  if (url === null) return null;
  return /\b(GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})\b/i.exec(url)?.[1] ?? null;
}

function advisoryId(
  source: unknown,
  ghsa: unknown,
  url: string | null,
  invalidId?: () => void,
): string | null {
  const fromField = typeof ghsa === 'string' && /^GHSA-/i.test(ghsa) ? ghsa : null;
  const id =
    fromField ??
    ghsaFromUrl(url) ??
    (typeof source === 'number' && Number.isFinite(source)
      ? String(source)
      : typeof source === 'string'
        ? source
        : null);
  if (id === null || !validAdvisoryId(id)) {
    invalidId?.();
    return null;
  }
  if (/^ghsa-/i.test(id)) return `GHSA-${id.slice(5).toLowerCase()}`;
  return id.toUpperCase();
}

function httpUrl(value: unknown): string | null {
  const url = text(value, 500);
  if (url === null || !URL.canParse(url)) return null;
  const protocol = new URL(url).protocol;
  return protocol === 'https:' || protocol === 'http:' ? url : null;
}

/** Deduplicated by (id, package) and sorted by package, then id. */
function finish(list: readonly AuditAdvisory[]): AuditParseResult {
  const unique = new Map<string, AuditAdvisory>();
  for (const advisory of list) {
    const key = `${advisory.id}\n${advisory.packageName}`;
    if (!unique.has(key)) unique.set(key, advisory);
  }
  const advisories = [...unique.values()]
    .sort(
      (a, b) => a.packageName.localeCompare(b.packageName, 'en') || a.id.localeCompare(b.id, 'en'),
    )
    .slice(0, MAX_ADVISORIES);
  return { ok: true, advisories };
}

function errorOf(report: Record<string, unknown>): string | null {
  const error = report['error'];
  if (!isRecord(error)) return null;
  return (
    text(error['summary']) ??
    text(error['message']) ??
    text(error['code']) ??
    'audit reported an error'
  );
}

/** A legacy advisory object (`advisories[id]` of npm 6 / pnpm, `data.advisory` of Yarn). */
function legacyAdvisory(value: unknown, invalidId?: () => void): AuditAdvisory | null {
  if (!isRecord(value)) return null;
  const severity = mapSeverity(value['severity']);
  const packageName = text(value['module_name'], 214);
  if (severity === null || packageName === null) return null;
  const url = httpUrl(value['url']);
  const id = advisoryId(value['id'], value['github_advisory_id'], url, invalidId);
  if (id === null) return null;
  return {
    id,
    packageName,
    severity,
    title: text(value['title']) ?? `Advisory ${id}`,
    url,
    vulnerableRange: text(value['vulnerable_versions'], 200) ?? '*',
  };
}

/** npm 7+ (`auditReportVersion: 2`): advisories are the object entries of each `via`. */
export function parseNpmAuditV2(report: unknown, invalidId?: () => void): AuditParseResult {
  if (!isRecord(report)) return { ok: false, message: 'audit output is not a JSON object' };
  const error = errorOf(report);
  if (error !== null) return { ok: false, message: error };
  const vulnerabilities = report['vulnerabilities'];
  if (!isRecord(vulnerabilities)) {
    return { ok: false, message: 'audit output has no vulnerabilities map' };
  }
  const list: AuditAdvisory[] = [];
  for (const entry of Object.values(vulnerabilities)) {
    if (!isRecord(entry) || !Array.isArray(entry['via'])) continue;
    for (const via of entry['via']) {
      // A string `via` names another vulnerable package; its own entry lists the advisory.
      if (!isRecord(via)) continue;
      const severity = mapSeverity(via['severity']);
      const packageName = text(via['name'], 214) ?? text(entry['name'], 214);
      if (severity === null || packageName === null) continue;
      const url = httpUrl(via['url']);
      const id = advisoryId(via['source'], undefined, url, invalidId);
      if (id === null) continue;
      list.push({
        id,
        packageName,
        severity,
        title: text(via['title']) ?? `Advisory ${id}`,
        url,
        vulnerableRange: text(via['range'], 200) ?? '*',
      });
    }
  }
  return finish(list);
}

/** npm 6 and pnpm: `{ advisories: { "<id>": { module_name, severity, … } } }`. */
export function parseLegacyAdvisories(report: unknown, invalidId?: () => void): AuditParseResult {
  if (!isRecord(report)) return { ok: false, message: 'audit output is not a JSON object' };
  const error = errorOf(report);
  if (error !== null) return { ok: false, message: error };
  const advisories = report['advisories'];
  if (!isRecord(advisories)) return { ok: false, message: 'audit output has no advisories map' };
  const list: AuditAdvisory[] = [];
  for (const value of Object.values(advisories)) {
    const advisory = legacyAdvisory(value, invalidId);
    if (advisory !== null) list.push(advisory);
  }
  return finish(list);
}

/** Yarn classic: one JSON object per line; `auditAdvisory` lines carry the advisories. */
export function parseYarnClassicNdjson(output: string, invalidId?: () => void): AuditParseResult {
  const list: AuditAdvisory[] = [];
  let recognised = false;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const type = parsed['type'];
    if (type === 'error') {
      return { ok: false, message: text(parsed['data']) ?? 'yarn audit reported an error' };
    }
    if (type === 'auditSummary') recognised = true;
    if (type === 'auditAdvisory' && isRecord(parsed['data'])) {
      recognised = true;
      const advisory = legacyAdvisory(parsed['data']['advisory'], invalidId);
      if (advisory !== null) list.push(advisory);
    }
  }
  if (!recognised) return { ok: false, message: 'yarn audit output has no audit summary' };
  return finish(list);
}

/** Parses the stdout of `<pm> audit --json` for the manager that produced it. */
export function parseAuditOutput(
  pm: Exclude<AuditPackageManager, 'bun'>,
  stdout: string,
  invalidId?: () => void,
): AuditParseResult {
  const body = (stdout.charCodeAt(0) === 0xfeff ? stdout.slice(1) : stdout).trim();
  if (body === '') return { ok: false, message: 'audit produced no output' };
  if (pm === 'yarn') return parseYarnClassicNdjson(body, invalidId);
  let report: unknown;
  try {
    report = JSON.parse(body);
  } catch {
    return { ok: false, message: 'audit output is not valid JSON' };
  }
  if (!isRecord(report)) return { ok: false, message: 'audit output is not a JSON object' };
  const error = errorOf(report);
  if (error !== null) return { ok: false, message: error };
  if (report['auditReportVersion'] === 2 || isRecord(report['vulnerabilities'])) {
    return parseNpmAuditV2(report, invalidId);
  }
  if (isRecord(report['advisories'])) return parseLegacyAdvisories(report, invalidId);
  return { ok: false, message: 'audit output has an unrecognised format' };
}
