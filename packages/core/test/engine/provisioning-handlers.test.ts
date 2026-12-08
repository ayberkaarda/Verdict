import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contract, type ProvisioningProgressParams } from '@verdict/shared';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { projects, workspaceTrust } from '../../src/db/schema.js';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import {
  appDataChromiumExecutable,
  appDataDirInsideProject,
  useAppDataBrowsers,
} from '../../src/provisioning/index.js';
import {
  fakeInstaller,
  fakeTool,
  hangingInstaller,
  pathOf,
  tempDir,
  writeBuild,
} from '../provisioning/helpers.js';

let db: DatabaseService;
let data: ReturnType<typeof tempDir>;

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
  data = tempDir('verdict-app-');
});

afterEach(() => {
  useAppDataBrowsers(undefined);
  db.close();
  data.cleanup();
});

describe('provisioning handlers', () => {
  it('answers status, install and cancel within the contract', async () => {
    const progress: ProvisioningProgressParams[] = [];
    let installer = hangingInstaller(data.dir);
    const handlers = createEngineHandlers({
      db,
      provisioning: {
        appDataDir: data.dir,
        env: pathOf(),
        readVersion: () => Promise.resolve(null),
        installer: (run) => installer(run),
        onProgress: (params) => progress.push(params),
      },
    });

    const status = await handlers['engine.provisioning.status']({});
    contract['engine.provisioning.status'].result.parse(status);
    expect(status.browser.state).toBe('missing');

    const started = contract['engine.provisioning.browser.install'].result.parse(
      await handlers['engine.provisioning.browser.install']({}),
    );
    if (!started.ok || started.downloadId === null) throw new Error('not started');
    await expect.poll(() => progress.length).toBeGreaterThan(0);
    await expect(
      handlers['engine.provisioning.browser.cancel']({ downloadId: started.downloadId }),
    ).resolves.toEqual({ cancelled: true });
    expect(progress.at(-1)?.phase).toBe('cancelled');

    installer = fakeInstaller(data.dir);
    const retried = await handlers['engine.provisioning.browser.install']({});
    expect(retried).toMatchObject({ ok: true, alreadyInstalled: false });
    await expect.poll(() => progress.at(-1)?.phase).toBe('done');
    await expect(handlers['engine.provisioning.status']({})).resolves.toMatchObject({
      browser: { state: 'installed' },
    });
  });

  it('never searches an opened, untrusted or revoked workspace for host tools', async () => {
    const opened = join(data.dir, 'opened');
    const revoked = join(data.dir, 'revoked');
    fakeTool(join(opened, 'bin'), 'node');
    fakeTool(join(revoked, 'bin'), 'npm');
    db.db
      .insert(projects)
      .values({ id: 'p1', path: opened, name: 'opened', fingerprint: 'f', createdAt: 1 })
      .run();
    db.db
      .insert(workspaceTrust)
      .values({ id: 't1', canonicalPath: revoked, scriptsHash: 'h', trustedAt: 1, revokedAt: 2 })
      .run();
    const handlers = createEngineHandlers({
      db,
      provisioning: {
        appDataDir: data.dir,
        env: pathOf(join(opened, 'bin'), join(revoked, 'bin')),
        readVersion: () => Promise.resolve(null),
      },
    });
    const status = await handlers['engine.provisioning.status']({});
    expect(status.tools.filter((tool) => tool.found)).toEqual([]);
  });

  it('never uses or installs a browser in a data directory inside a repository', async () => {
    const repo = join(data.dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const dataDir = join(repo, '.verdict');
    writeBuild(dataDir);
    const handlers = createEngineHandlers({
      db,
      provisioning: {
        appDataDir: dataDir,
        env: pathOf(),
        readVersion: () => Promise.resolve(null),
        installer: fakeInstaller(dataDir),
      },
    });
    const status = await handlers['engine.provisioning.status']({});
    expect(status.browser.state).toBe('missing');
    expect(appDataChromiumExecutable({})).toBeUndefined();
    await expect(handlers['engine.provisioning.browser.install']({})).resolves.toMatchObject({
      ok: false,
      code: 'not_writable',
    });
  });

  it('decides whether a data directory lies in a project', () => {
    const home = join(data.dir, 'home');
    mkdirSync(join(home, '.git'), { recursive: true });
    // A dotfiles repository in the home folder does not count.
    expect(appDataDirInsideProject(join(home, '.local', 'verdict'), [], home)).toBe(false);
    expect(appDataDirInsideProject(join(home, 'w', 'data'), [join(home, 'w')], home)).toBe(true);
  });

  it('answers with an error when no app data directory is known', async () => {
    const handlers = createEngineHandlers({ db });
    await expect(handlers['engine.provisioning.status']({})).rejects.toThrow(/not available/);
  });
});
