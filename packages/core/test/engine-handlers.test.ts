import { describe, expect, it } from 'vitest';
import { createDatabase, createEngineHandlers, ENGINE_VERSION } from '@verdict/core';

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
});
