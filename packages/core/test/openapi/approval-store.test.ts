import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from '../../src/db/database.js';
import { projects } from '../../src/db/schema.js';
import { OpenApiApprovalStore } from '../../src/openapi/approval-store.js';

let database: DatabaseService;
let store: OpenApiApprovalStore;
let clock = 1000;

function addProject(id: string): void {
  database.db
    .insert(projects)
    .values({ id, path: `/work/${id}`, name: id, fingerprint: 'f', createdAt: 1 })
    .run();
}

beforeEach(() => {
  database = DatabaseService.open({ filePath: ':memory:' });
  store = new OpenApiApprovalStore(database, () => clock);
  addProject('p1');
  addProject('p2');
});

afterEach(() => {
  database.close();
});

describe('OpenApiApprovalStore', () => {
  it('has no approval until one is stored, and then approves nothing by default', () => {
    expect(store.get('p1', 'http://127.0.0.1:3201')).toBeNull();
    expect(store.modeFor('p1', 'http://127.0.0.1:3201')).toEqual({
      kind: 'approved',
      operations: new Set(),
    });
  });

  it('stores the set per project and normalised origin, keeping only GET keys', () => {
    clock = 2000;
    const saved = store.set('p1', 'http://127.0.0.1:3201/', [
      'GET /b',
      'GET /a',
      'GET /a',
      'POST /a',
      'DELETE /b',
      'get /c',
    ]);
    expect(saved).toEqual({
      projectId: 'p1',
      origin: 'http://127.0.0.1:3201',
      operations: ['GET /a', 'GET /b'],
      approvedAt: 2000,
    });
    expect(store.get('p1', 'http://127.0.0.1:3201')).toEqual(saved);
    expect(store.get('p2', 'http://127.0.0.1:3201')).toBeNull();
    expect(store.get('p1', 'http://127.0.0.1:3202')).toBeNull();
    expect(store.get('p1', 'http://localhost:3201')).toBeNull();
  });

  it('replaces, withdraws and clears', () => {
    store.set('p1', 'http://127.0.0.1:3201', ['GET /a', 'GET /b']);
    clock = 3000;
    store.set('p1', 'http://127.0.0.1:3201', ['GET /a', 'GET /c']);
    expect(store.get('p1', 'http://127.0.0.1:3201')?.operations).toEqual(['GET /a', 'GET /c']);

    const after = store.withdraw('p1', 'http://127.0.0.1:3201', ['GET /a']);
    expect(after?.operations).toEqual(['GET /c']);
    expect(store.modeFor('p1', 'http://127.0.0.1:3201')).toEqual({
      kind: 'approved',
      operations: new Set(['GET /c']),
    });
    expect(store.withdraw('p2', 'http://127.0.0.1:3201', ['GET /a'])).toBeNull();

    store.set('p1', 'http://127.0.0.1:4000', []);
    expect(store.list('p1').map((a) => [a.origin, a.operations])).toEqual([
      ['http://127.0.0.1:3201', ['GET /c']],
      ['http://127.0.0.1:4000', []],
    ]);
    expect(store.clear('p1', 'http://127.0.0.1:3201')).toBe(true);
    expect(store.clear('p1', 'http://127.0.0.1:3201')).toBe(false);
    expect(store.get('p1', 'http://127.0.0.1:3201')).toBeNull();
  });

  it('is deleted with its project', () => {
    store.set('p1', 'http://127.0.0.1:3201', ['GET /a']);
    database.db.delete(projects).where(eq(projects.id, 'p1')).run();
    expect(store.list('p1')).toEqual([]);
  });

  it('refuses an origin that is not http(s)', () => {
    expect(() => store.set('p1', 'file:///etc', ['GET /a'])).toThrow();
  });
});
