import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  mapSeverity,
  parseAuditOutput,
  parseLegacyAdvisories,
  parseNpmAuditV2,
  parseYarnClassicNdjson,
} from '../../../src/scanner/audit/parse.js';
import { advisoriesToCandidates } from '../../../src/scanner/audit/to-findings.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/audit');
const read = (name: string): string => readFileSync(path.join(fixtures, name), 'utf8');

describe('audit output parsers', () => {
  it('maps severities, dropping info', () => {
    expect(
      ['critical', 'high', 'moderate', 'medium', 'low', 'info', 'x', 3].map(mapSeverity),
    ).toEqual(['critical', 'high', 'medium', 'medium', 'low', null, null, null]);
  });

  it('reads npm 7+ reports from the via objects, skipping string vias and info', () => {
    const result = parseNpmAuditV2(JSON.parse(read('npm-v2.json')));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.advisories).toEqual([
      {
        id: 'GHSA-p6mc-m468-83gw',
        packageName: 'lodash',
        severity: 'high',
        title: 'Prototype Pollution in lodash',
        url: 'https://github.com/advisories/GHSA-p6mc-m468-83gw',
        vulnerableRange: '>=3.7.0 <4.17.19',
      },
      {
        id: 'GHSA-x5rq-j2xg-h7qm',
        packageName: 'lodash',
        severity: 'medium',
        title: 'Regular Expression Denial of Service (ReDoS) in lodash',
        url: 'https://github.com/advisories/GHSA-x5rq-j2xg-h7qm',
        vulnerableRange: '<4.17.21',
      },
      {
        id: 'GHSA-xvch-5gv4-984h',
        packageName: 'minimist',
        severity: 'critical',
        title: 'Prototype Pollution in minimist',
        url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h',
        vulnerableRange: '<0.2.4',
      },
    ]);
  });

  it('reads the legacy advisories map of pnpm and npm 6', () => {
    const pnpm = parseLegacyAdvisories(JSON.parse(read('pnpm-legacy.json')));
    expect(pnpm.ok && pnpm.advisories.map((a) => [a.id, a.packageName, a.severity])).toEqual([
      ['GHSA-p6mc-m468-83gw', 'lodash', 'low'],
      ['GHSA-xvch-5gv4-984h', 'minimist', 'critical'],
    ]);
    const npm6 = parseLegacyAdvisories(JSON.parse(read('npm6-legacy.json')));
    expect(npm6.ok && npm6.advisories).toEqual([
      {
        id: '1500',
        packageName: 'yargs-parser',
        severity: 'low',
        title: 'Prototype Pollution',
        url: 'https://npmjs.com/advisories/1500',
        vulnerableRange: '<13.1.2 || >=14.0.0 <15.0.1 || >=16.0.0 <18.1.2',
      },
    ]);
  });

  it('reads Yarn classic NDJSON and deduplicates repeated advisories', () => {
    const result = parseYarnClassicNdjson(read('yarn-classic.ndjson'));
    expect(result.ok && result.advisories.map((a) => [a.id, a.packageName, a.severity])).toEqual([
      ['GHSA-x5rq-j2xg-h7qm', 'lodash', 'medium'],
      ['GHSA-xvch-5gv4-984h', 'minimist', 'critical'],
    ]);
    expect(parseYarnClassicNdjson('{"type":"error","data":"Request failed"}\n')).toEqual({
      ok: false,
      message: 'Request failed',
    });
    expect(parseYarnClassicNdjson('{"type":"info","data":"x"}\n').ok).toBe(false);
  });

  it('dispatches by manager and format, and fails on errors and unknown output', () => {
    expect(parseAuditOutput('npm', read('npm-v2.json')).ok).toBe(true);
    expect(parseAuditOutput('npm', read('npm-v2-clean.json'))).toEqual({
      ok: true,
      advisories: [],
    });
    expect(parseAuditOutput('pnpm', read('pnpm-legacy.json')).ok).toBe(true);
    expect(parseAuditOutput('yarn', read('yarn-classic.ndjson')).ok).toBe(true);
    expect(parseAuditOutput('npm', read('npm-error.json'))).toEqual({
      ok: false,
      message: 'This command requires an existing lockfile.',
    });
    expect(
      parseAuditOutput('pnpm', '{"error":{"code":"ERR_PNPM_AUDIT_BAD_RESPONSE","message":"bad"}}'),
    ).toEqual({ ok: false, message: 'bad' });
    expect(parseAuditOutput('npm', '').ok).toBe(false);
    expect(parseAuditOutput('npm', 'not json').ok).toBe(false);
    expect(parseAuditOutput('npm', '{"hello":1}').ok).toBe(false);
    expect(parseAuditOutput('npm', '[1]').ok).toBe(false);
  });

  it('ignores malformed entries and refuses odd ids', () => {
    const result = parseLegacyAdvisories({
      advisories: {
        a: { id: 'a b;c', module_name: 'x', severity: 'high' },
        b: { id: 7, module_name: 42, severity: 'high' },
        c: 'nope',
        d: { id: 9, module_name: 'ok', severity: 'high', url: 'javascript:alert(1)' },
      },
    });
    expect(result.ok && result.advisories).toEqual([
      {
        id: '9',
        packageName: 'ok',
        severity: 'high',
        title: 'Advisory 9',
        url: null,
        vulnerableRange: '*',
      },
    ]);
  });
});

describe('advisories to candidates', () => {
  it('emits one deterministic candidate per advisory and package, in a stable order', () => {
    const parsed = parseYarnClassicNdjson(read('yarn-classic.ndjson'));
    if (!parsed.ok) throw new Error('fixture did not parse');
    const twice = [...parsed.advisories, ...[...parsed.advisories].reverse()];
    const candidates = advisoriesToCandidates(twice, 'yarn.lock', 'yarn');
    expect(candidates).toEqual(advisoriesToCandidates(parsed.advisories, 'yarn.lock', 'yarn'));
    expect(candidates.map((c) => [c.ruleId, c.target, c.severity])).toEqual([
      ['deps.advisory:GHSA-x5rq-j2xg-h7qm', 'yarn.lock#lodash', 'medium'],
      ['deps.advisory:GHSA-xvch-5gv4-984h', 'yarn.lock#minimist', 'critical'],
    ]);
    const [first] = candidates;
    expect(first).toMatchObject({
      kind: 'audit',
      confidence: 1,
      verification: 'deterministic',
      locations: [{ path: 'yarn.lock', line: 1, column: 1 }],
    });
    expect(first?.observations[0]?.evidenceIds).toEqual(['source:yarn.lock:1']);
    expect(first?.hypothesis).toContain('https://github.com/advisories/GHSA-x5rq-j2xg-h7qm');
  });

  it('keeps two packages hit by the same advisory apart', () => {
    const advisory = {
      id: 'GHSA-aaaa-bbbb-cccc',
      severity: 'high' as const,
      title: 'Bad',
      url: null,
      vulnerableRange: '<2',
    };
    const candidates = advisoriesToCandidates(
      [
        { ...advisory, packageName: 'b' },
        { ...advisory, packageName: 'a' },
      ],
      'package-lock.json',
      'npm',
    );
    expect(candidates.map((c) => c.target)).toEqual(['package-lock.json#a', 'package-lock.json#b']);
  });
});
