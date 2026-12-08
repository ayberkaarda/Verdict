import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contract } from '@verdict/shared';
import {
  createConsentHistoryHandlers,
  listConsentHistory,
  recordConsent,
} from '../../src/consent-history/index.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';

const CLOUD = {
  kind: 'cloud_consent',
  decision: 'granted',
  origin: 'https://provider.example:443',
} as const;

let db: DatabaseService;

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
});

afterEach(() => {
  db.close();
});

describe('consent history', () => {
  it('appends only decision metadata and exposes the contract handler', async () => {
    const decision = {
      ...CLOUD,
      origin: 'https://account:seed-password@provider.example/private?token=seed-token#fragment',
      at: 42,
      apiKey: 'seed-key',
      cookie: 'seed-cookie',
    };
    const entry = recordConsent(db, decision);
    const params = contract['engine.consentHistory.list'].params.parse({});
    const list = createConsentHistoryHandlers(db)['engine.consentHistory.list'];
    expect(await list(params)).toEqual({
      entries: [
        {
          id: entry.id,
          at: 42,
          ...CLOUD,
          path: null,
          action: null,
          runId: null,
        },
      ],
      nextCursor: null,
    });
    const rows = db.sqlite.prepare('SELECT * FROM consent_history').all();
    expect(JSON.stringify(rows)).not.toContain('seed-');
    expect(db.sqlite.pragma('table_info(consent_history)')).toMatchObject([
      { name: 'id' },
      { name: 'at' },
      { name: 'kind' },
      { name: 'decision' },
      { name: 'path' },
      { name: 'origin' },
      { name: 'action' },
      { name: 'run_id' },
    ]);
  });

  it('pages newest first across ties and filters every page by kind', () => {
    const older = recordConsent(db, { ...CLOUD, at: 20 });
    const tied = [recordConsent(db, { ...CLOUD, at: 30 }), recordConsent(db, { ...CLOUD, at: 30 })];
    const newer = recordConsent(db, { ...CLOUD, at: 40 });
    const trust = recordConsent(db, {
      kind: 'workspace_trust',
      decision: 'revoked',
      path: '/workspace',
      at: 35,
    });
    const newest = tied.sort((a, b) => (a.id < b.id ? 1 : -1));
    expect(listConsentHistory(db).entries).toEqual([newer, trust, ...newest, older]);

    const filter = { kind: 'cloud_consent', limit: 2 } as const;
    const first = listConsentHistory(db, filter);
    expect(first.entries).toEqual([newer, newest[0]]);
    expect(first.nextCursor).toBe(`30:${newest[0]?.id ?? ''}`);
    if (first.nextCursor === null) throw new Error('Expected a second page');
    recordConsent(db, { ...CLOUD, at: 50 });
    expect(listConsentHistory(db, { ...filter, cursor: first.nextCursor })).toEqual({
      entries: [newest[1], older],
      nextCursor: null,
    });
  });

  it('validates limits and defaults to 50 entries', () => {
    for (let at = 0; at < 51; at += 1) recordConsent(db, { ...CLOUD, at });
    expect(listConsentHistory(db).entries).toHaveLength(50);
    expect(listConsentHistory(db, { limit: 1 }).entries).toHaveLength(1);
    expect(listConsentHistory(db, { limit: 200 }).entries).toHaveLength(51);
    expect(() => listConsentHistory(db, { limit: 0 })).toThrow();
    expect(() => listConsentHistory(db, { limit: 201 })).toThrow();
    expect(() => listConsentHistory(db, { cursor: 'broken' })).toThrow();
  });

  it('aborts updates, deletes and replacements of existing rows', () => {
    const entry = recordConsent(db, CLOUD);
    const update = db.sqlite.prepare(
      `UPDATE consent_history SET decision = 'revoked' WHERE id = ?`,
    );
    const remove = db.sqlite.prepare('DELETE FROM consent_history WHERE id = ?');
    const replace = db.sqlite
      .prepare(`INSERT OR REPLACE INTO consent_history (id, at, kind, decision)
      VALUES (?, 1, 'cloud_consent', 'revoked')`);
    for (const statement of [update, remove, replace]) {
      expect(() => statement.run(entry.id)).toThrow('consent_history is append-only');
    }
    expect(listConsentHistory(db).entries).toEqual([entry]);
  });

  it('aborts replacements and upserts that conflict on an existing rowid', () => {
    const entry = recordConsent(db, CLOUD);
    const { rowid } = db.sqlite
      .prepare('SELECT rowid FROM consent_history WHERE id = ?')
      .get(entry.id) as { rowid: number };
    const replace = db.sqlite.prepare(`INSERT OR REPLACE INTO consent_history
      (rowid, id, at, kind, decision, origin) VALUES (?, 'other', 1, 'cloud_consent', 'revoked', 'https://x.example')`);
    const upsert = db.sqlite.prepare(`INSERT INTO consent_history
      (rowid, id, at, kind, decision, origin) VALUES (?, 'other', 1, 'cloud_consent', 'revoked', 'https://x.example')
      ON CONFLICT DO UPDATE SET decision = 'revoked'`);
    for (const statement of [replace, upsert]) {
      expect(() => statement.run(rowid)).toThrow('consent_history is append-only');
    }
    expect(listConsentHistory(db).entries).toEqual([entry]);
    // Ordinary appends still work.
    recordConsent(db, CLOUD);
    expect(listConsentHistory(db).entries).toHaveLength(2);
  });

  it('keeps one-run decisions when the run is deleted', () => {
    db.sqlite.exec(`INSERT INTO runs
      (id, target_json, origins_json, mode, status, phase, started_at, partial)
      VALUES ('run-1', '{}', '[]', 'deep', 'completed', 'done', 1, 0)`);
    const entry = recordConsent(db, {
      kind: 'probe_authorisation',
      decision: 'declined',
      origin: 'http://localhost:3000',
      runId: 'run-1',
    });
    db.sqlite.exec("DELETE FROM runs WHERE id = 'run-1'");
    expect(listConsentHistory(db).entries).toEqual([entry]);
  });
});
