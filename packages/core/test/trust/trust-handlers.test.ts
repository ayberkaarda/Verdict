import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';

const ROOT_SECRET = 'root-Seeded-Secret-0b3f9e11';
const PACKAGE_SECRET = 'pkg-Seeded-Secret-7c41d2aa';
const CONFIGURED_SECRET = 'cfg-Seeded-Secret-52e8a6d0';

let db: DatabaseService;
let base: string;

function writeProject(root: string, dev: string): void {
  mkdirSync(join(root, 'apps', 'web'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'demo', workspaces: ['apps/*'], scripts: { dev: 'turbo dev' } }),
  );
  writeFileSync(
    join(root, 'apps', 'web', 'package.json'),
    JSON.stringify({ name: 'web', scripts: { dev } }),
  );
}

function handlers() {
  return createEngineHandlers({
    db,
    runs: { dataDir: join(base, 'data'), extraSecrets: [CONFIGURED_SECRET] },
  });
}

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
  base = mkdtempSync(join(tmpdir(), 'verdict-trust-handlers-'));
});

afterEach(() => {
  db.close();
  rmSync(base, { recursive: true, force: true });
});

describe('engine workspace trust handlers', () => {
  it('redacts root, package-local and configured secrets from the scripts it shows', async () => {
    const root = join(base, 'project');
    writeProject(root, `vite --base /${PACKAGE_SECRET}/${ROOT_SECRET}/${CONFIGURED_SECRET}`);
    writeFileSync(join(root, '.env'), `SESSION_SECRET=${ROOT_SECRET}\n`);
    writeFileSync(join(root, 'apps', 'web', '.env.local'), `API_KEY=${PACKAGE_SECRET}\n`);

    const engine = handlers();
    const shown = JSON.stringify(await engine['engine.workspace.trustStatus']({ path: root }));
    expect(shown).not.toContain(PACKAGE_SECRET);
    expect(shown).not.toContain(ROOT_SECRET);
    expect(shown).not.toContain(CONFIGURED_SECRET);
    expect(shown).toContain('vite');
  });

  it('refuses a grant when the folder no longer resolves to the canonical path shown', async () => {
    const shownRoot = join(base, 'shown');
    const otherRoot = join(base, 'other');
    writeProject(shownRoot, 'vite');
    writeProject(otherRoot, 'vite');
    const link = join(base, 'link');
    symlinkSync(shownRoot, link, 'junction');

    const engine = handlers();
    const status = await engine['engine.workspace.trustStatus']({ path: link });
    expect(status.canonicalPath).toBe(realpathSync.native(shownRoot));

    // The link now points at another checkout with identical scripts.
    unlinkSync(link);
    symlinkSync(otherRoot, link, 'junction');
    const granted = await engine['engine.workspace.trust']({
      path: link,
      canonicalPath: status.canonicalPath,
      scriptsHash: status.scriptsHash,
      lockfileHash: status.lockfileHash,
    });
    expect(granted.state).not.toBe('trusted');
    const trust = new WorkspaceTrustStore(db);
    expect(await trust.isTrusted(realpathSync.native(otherRoot))).toBe(false);
    expect(await trust.isTrusted(realpathSync.native(shownRoot))).toBe(false);
  });
});
