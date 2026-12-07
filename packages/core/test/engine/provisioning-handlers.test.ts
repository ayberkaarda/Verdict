import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contract, type ProvisioningProgressParams } from '@verdict/shared';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import { useAppDataBrowsers } from '../../src/provisioning/index.js';
import { fakeInstaller, hangingInstaller, pathOf, tempDir } from '../provisioning/helpers.js';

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

  it('answers with an error when no app data directory is known', async () => {
    const handlers = createEngineHandlers({ db });
    await expect(handlers['engine.provisioning.status']({})).rejects.toThrow(/not available/);
  });
});
