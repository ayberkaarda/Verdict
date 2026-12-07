import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ScannerSummary } from '@verdict/shared';
import { createEngineHandlers, type EngineHandlers } from '../../src/engine/handlers.js';
import { GrantScope } from '../../src/engine/grant-scope.js';
import { DYNAMIC_SECRET, seedHistory, type Seeded } from './history-seed.js';

const ORIGIN = 'http://localhost:3000';
const SCANNER: ScannerSummary = {
  status: 'completed',
  sast: { status: 'completed', filesScanned: 12, filesSkipped: 1 },
  headers: { status: 'completed' },
  verification: { confirmed: 1, rejected: 0, unverified: 0 },
  audit: { status: 'not_run', reason: 'no_consent' },
};

let seeded: Seeded;
let handlers: EngineHandlers;

beforeEach(() => {
  return seedHistory().then((s) => {
    seeded = s;
    s.db.sqlite
      .prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
          observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
          files_json, critic_json, group_key, rule_id, target, verification)
         values ('f-scan', ?, 'scanner', 'high', 0.9, 'security', 'Hardcoded key', '[]', 'h', 'r',
          '[]', 'none', '[]', '{}', 'g-scan', 'secrets.key', 'src/a.ts', 'llm_confirmed')`,
      )
      .run(s.run2);
    s.db.sqlite
      .prepare('update runs set scanner_json = ? where id = ?')
      .run(JSON.stringify(SCANNER), s.run2);
    handlers = createEngineHandlers({
      db: s.db,
      runs: { dataDir: s.dataDir, extraSecrets: [DYNAMIC_SECRET] },
    });
  });
});

afterEach(() => {
  seeded.close();
});

describe('scanner fields in history', () => {
  it('returns RunDetail.scanner and FindingInfo.verification', async () => {
    const detail = await handlers['engine.runs.get']({ runId: seeded.run2 });
    expect(detail?.scanner).toEqual(SCANNER);
    const { findings } = await handlers['engine.findings.list']({ runId: seeded.run2 });
    const scan = findings.find((f) => f.id === 'f-scan');
    expect(scan).toMatchObject({
      ruleId: 'secrets.key',
      target: 'src/a.ts',
      verification: 'llm_confirmed',
    });
    const llm = findings.find((f) => f.id === seeded.findings.llm);
    expect(llm).toBeDefined();
    expect('verification' in (llm ?? {})).toBe(false);
  });

  it('omits scanner for runs stored without a summary', async () => {
    const detail = await handlers['engine.runs.get']({ runId: seeded.run1 });
    expect(detail !== null && 'scanner' in detail).toBe(false);
  });

  it('lets verification through (and withholds the source-derived rule id) the source-withheld MCP allowlist', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'verdict-scan-grants-')));
    const folder = join(base, 'shop');
    mkdirSync(folder, { recursive: true });
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    seeded.db.sqlite
      .prepare('update projects set path = ? where id = ?')
      .run(folder, seeded.projectId);
    seeded.db.sqlite
      .prepare('update runs set target_json = ?, origins_json = ? where id = ?')
      .run(
        JSON.stringify({ kind: 'attach', url: `${ORIGIN}/`, projectPath: folder }),
        JSON.stringify([ORIGIN]),
        seeded.run2,
      );
    const scope = new GrantScope({
      db: seeded.db,
      history: handlers,
      grants: () => ({ roots: [outside], origins: [ORIGIN] }),
    });
    const withheld = await scope.findings(seeded.run2);
    const scan = withheld?.find((f) => f.id === 'f-scan');
    expect(scan).toMatchObject({
      verification: 'llm_confirmed',
      ruleId: null,
      target: null,
    });
    expect(scan?.title).not.toContain('Hardcoded');
    const detail = await scope.getRun(seeded.run2);
    expect(detail !== null && 'scanner' in detail).toBe(false);
  });

  it('withholds source-derived rule ids from browser-only grants', async () => {
    const insert = seeded.db.sqlite.prepare(
      `insert into findings (id, run_id, source, severity, confidence, category, title,
        observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
        files_json, critic_json, group_key, rule_id, target, verification)
       values (?, ?, 'scanner', 'high', 1, 'security', 't', '[]', 'h', 'r', '[]', 'none', '[]',
        '{}', ?, ?, ?, 'deterministic')`,
    );
    insert.run('f-dep', seeded.run2, 'g1', 'deps.advisory:GHSA-1', 'package-lock.json#lodash');
    insert.run('f-sast', seeded.run2, 'g2', 'secrets.key', 'src/b.ts');
    insert.run('f-hdr', seeded.run2, 'g3', 'headers.missing-csp', `${ORIGIN}/`);
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'verdict-scan-rules-')));
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    seeded.db.sqlite
      .prepare('update runs set target_json = ?, origins_json = ? where id = ?')
      .run(
        JSON.stringify({ kind: 'attach', url: `${ORIGIN}/` }),
        JSON.stringify([ORIGIN]),
        seeded.run2,
      );
    const scope = new GrantScope({
      db: seeded.db,
      history: handlers,
      grants: () => ({ roots: [outside], origins: [ORIGIN] }),
    });
    const items = (await scope.findings(seeded.run2)) ?? [];
    const byId = new Map(items.map((f) => [f.id, f]));
    expect(byId.get('f-dep')).toMatchObject({
      ruleId: null,
      severity: 'high',
      category: 'security',
    });
    expect(byId.get('f-sast')?.ruleId).toBeNull();
    expect(byId.get('f-hdr')?.ruleId).toBe('headers.missing-csp');
    expect(JSON.stringify(items)).not.toContain('GHSA-1');
  });
});

describe('probe findings in history', () => {
  it('returns the probe summary and shows probe evidence under an origin grant', async () => {
    const probes = {
      status: 'completed' as const,
      origins: [{ origin: ORIGIN, status: 'managed' as const }],
      probes: [
        { id: 'open_redirect' as const, status: 'completed' as const, requests: 2, findings: 1 },
      ],
      requests: 2,
    };
    seeded.db.sqlite
      .prepare('update runs set scanner_json = ? where id = ?')
      .run(JSON.stringify({ ...SCANNER, probes }), seeded.run2);
    seeded.db.sqlite
      .prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
          observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
          files_json, critic_json, group_key, rule_id, target, verification)
         values ('f-probe', ?, 'probe', 'high', 1, 'security', 'Open CORS',
          '[{"text":"Origin echoed","evidenceIds":["ev-probe"]}]', 'h', 'r', '[]', 'none', '[]',
          '{}', 'g-probe', 'probe.cors', ?, 'deterministic')`,
      )
      .run(seeded.run2, `${ORIGIN}/api`);
    seeded.db.sqlite
      .prepare(
        `insert into evidence (id, run_id, owner_kind, owner_id, kind, path_or_json)
         values ('ev-probe', ?, 'finding', 'f-probe', 'http_response', '{}')`,
      )
      .run(seeded.run2);
    const detail = await handlers['engine.runs.get']({ runId: seeded.run2 });
    expect(detail?.scanner?.probes).toEqual(probes);

    seeded.db.sqlite
      .prepare('update runs set target_json = ?, origins_json = ? where id = ?')
      .run(
        JSON.stringify({ kind: 'attach', url: `${ORIGIN}/` }),
        JSON.stringify([ORIGIN]),
        seeded.run2,
      );
    const scope = new GrantScope({
      db: seeded.db,
      history: handlers,
      grants: () => ({ roots: [], origins: [ORIGIN] }),
    });
    const probe = (await scope.findings(seeded.run2))?.find((f) => f.id === 'f-probe');
    expect(probe?.ruleId).toBe('probe.cors');
    expect(probe?.observations.flatMap((o) => o.evidenceIds)).toEqual(['ev-probe']);
    expect(probe?.title).not.toContain('CORS');
  });
});
