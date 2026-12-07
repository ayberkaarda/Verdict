import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contract, dispatchRequest, type JsonRpcResponse } from '@verdict/shared';
import { describe, expect, it } from 'vitest';
import { createDatabase, createEngineHandlers, ENGINE_VERSION } from '@verdict/core';
import { WorkspaceTrustStore } from '../src/trust/trust-store.js';

describe('createEngineHandlers', () => {
  it('answers ping from core with the echo, version and clock', async () => {
    const db = createDatabase({ filePath: ':memory:' });
    try {
      const handlers = createEngineHandlers({ db, now: () => 42 });
      await expect(handlers['engine.ping']({ message: 'hi' })).resolves.toEqual({
        message: 'hi',
        engineVersion: ENGINE_VERSION,
        receivedAt: 42,
      });
    } finally {
      db.close();
    }
  });

  it('refuses a database that is not migrated', () => {
    const db = createDatabase({ filePath: ':memory:', migrate: false });
    try {
      expect(() => createEngineHandlers({ db })).toThrow(/__drizzle_migrations/);
    } finally {
      db.close();
    }
  });

  it('fails ping once the database is closed', async () => {
    const db = createDatabase({ filePath: ':memory:' });
    const handlers = createEngineHandlers({ db });
    db.close();
    await expect(handlers['engine.ping']({ message: 'x' })).rejects.toThrow();
  });

  it('answers the dependency-audit consent methods through the dispatcher', async () => {
    const db = createDatabase({ filePath: ':memory:' });
    const root = mkdtempSync(join(tmpdir(), 'verdict-audit-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
      writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await new WorkspaceTrustStore(db).grant(root);
      const handlers = createEngineHandlers({
        db,
        now: () => 7,
        runs: { dataDir: root, env: {} },
      });
      let id = 0;
      const call = async (method: string, params: unknown): Promise<unknown> => {
        const response: JsonRpcResponse = await dispatchRequest(contract, handlers, {
          jsonrpc: '2.0',
          id: (id += 1),
          method,
          params,
        });
        if ('error' in response) throw new Error(`${method}: ${response.error.message}`);
        return response.result;
      };

      const status = (await call('engine.audit.status', { path: root })) as {
        canonicalPath: string;
        trusted: boolean;
        packageManager: string | null;
        consented: boolean;
        registry: { origin: string } | null;
      };
      expect(status).toMatchObject({ trusted: true, packageManager: 'pnpm', consented: false });
      expect(await call('engine.audit.consents.list', {})).toEqual({ consents: [] });
      if (status.registry === null) throw new Error('no registry resolved');

      const granted = await call('engine.audit.consent.grant', {
        path: root,
        canonicalPath: status.canonicalPath,
        registryOrigin: status.registry.origin,
      });
      expect(granted).toMatchObject({ consented: true });
      expect(await call('engine.audit.consents.list', {})).toMatchObject({
        consents: [{ projectPath: status.canonicalPath, packageManager: 'pnpm', grantedAt: 7 }],
      });
      expect(await call('engine.audit.consent.revoke', { path: root })).toEqual({ revoked: true });
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
