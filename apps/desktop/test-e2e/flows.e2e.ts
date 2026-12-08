import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import { type RunningApp, launchApp, prepareDatabase, repoRoot } from './app';
import { type PageDriver, waitFor } from './driver';
import {
  type Fixture,
  attribute,
  byTestId,
  count,
  fill,
  provideBrowser,
  removeDir,
  startProbeApp,
  submitForm,
  waitForGone,
  waitForText,
} from './flow';

// Phase 7: the desktop app end to end against the real engine, with the window never shown.
// First-run provisioning, an attach run, a managed Quick run of a trusted fixture, the trust
// grant in Settings, and a shared report. No model provider is configured, so every run takes
// the deterministic path (no LLM call).

test.describe.configure({ mode: 'serial' });

/** A Quick run of the fixture takes about 10 s; the budget covers a cold CI runner. */
const RUN_TIMEOUT_MS = 150_000;

let started: RunningApp | undefined;
let work: string | undefined;
let dataDir: string | undefined;
let unlinkBrowser: (() => void) | undefined;
let attachFixture: Fixture | undefined;
let project = '';
let pickFile = '';

function running(): RunningApp {
  if (started === undefined) {
    throw new Error('the app did not start');
  }
  return started;
}

/** The next answer of the shell's folder picker (E2E build only). */
function answerPicker(path: string): void {
  writeFileSync(pickFile, `${path}\n`);
}

/** Waits until the run view shows a finished run of `launch` ('Attach' or 'Managed launch'). */
async function finishedRun(driver: PageDriver, launch: string): Promise<string> {
  await waitForText(driver, 'the run view', byTestId('run-view'), (text) => text.includes(launch));
  return waitFor(
    `the finished ${launch} run`,
    async () => {
      const view = await driver.text(byTestId('run-view'));
      return view?.includes(launch) === true ? await driver.text(byTestId('run-health')) : null;
    },
    (health) => health !== null,
    RUN_TIMEOUT_MS,
  ) as Promise<string>;
}

/** The test rows of the run shown, after opening its Tests section when needed. */
async function testRows(driver: PageDriver): Promise<string[]> {
  if ((await count(driver, byTestId('test-row'))) === 0) {
    await driver.click(byTestId('run-tab-tests'));
  }
  await waitFor(
    'test rows',
    () => count(driver, byTestId('test-row')),
    (rows) => rows > 0,
  );
  return driver.evaluate<string[]>(
    `[...document.querySelectorAll('[data-testid="test-row"]')].map((row) => row.dataset.status)`,
  );
}

/**
 * Waits for the share dialog to show the folder the report was written to and returns it. A
 * failed build fails at once with the message the dialog shows.
 */
async function savedFolder(
  driver: PageDriver,
  what: string,
  accept: (directory: string) => boolean,
): Promise<string> {
  const shown = await waitFor(
    what,
    async () => ({
      directory: (await driver.text(byTestId('share-directory')))?.trim() ?? null,
      failed: await driver.text(byTestId('share-failed')),
    }),
    ({ directory, failed }) => failed !== null || (directory !== null && accept(directory)),
    60_000,
  );
  if (shown.failed !== null || shown.directory === null) {
    throw new Error(`the report was not shared: ${shown.failed ?? 'no folder shown'}`);
  }
  return shown.directory;
}

test.beforeAll(async () => {
  // The long, canonical path, as a native folder picker answers. A runner's TEMP can be an 8.3
  // short name (C:\Users\RUNNER~1\...), which the engine refuses as a redirected destination.
  work = realpathSync.native(mkdtempSync(join(tmpdir(), 'verdict-e2e-flows-')));
  dataDir = join(work, 'data');
  mkdirSync(dataDir);
  prepareDatabase(dataDir);
  // The managed project is a copy: trust and the run never touch the repository's fixture.
  project = join(work, 'probe-app');
  cpSync(join(repoRoot, 'fixtures', 'probe-app'), project, { recursive: true });
  pickFile = join(work, 'pick-folder.txt');
  writeFileSync(pickFile, '');
  attachFixture = await startProbeApp();
  started = await launchApp(dataDir, { pickFolderFile: pickFile });
});

test.afterAll(async () => {
  await started?.stop();
  await attachFixture?.stop();
  unlinkBrowser?.();
  removeDir(work);
});

test('first run shows the real provisioning status and can be dismissed', async () => {
  const app = running();
  const { driver } = app;
  // Nothing is in the app data folder yet: the first-run screen replaces the shell.
  await waitForText(driver, 'the first-run screen', byTestId('first-run'), () => true, 90_000);
  // Node and the fixture's package manager come from the host (outside any project).
  await waitFor(
    'the host tool checks',
    async () => [
      await attribute(driver, byTestId('host-node'), 'data-state'),
      await attribute(driver, byTestId('host-pm'), 'data-state'),
    ],
    (states) => states.every((state) => state === 'found'),
    60_000,
  );
  expect(await attribute(driver, byTestId('host-engine'), 'data-state')).toBe('bundled');
  await waitForText(driver, 'Download Chromium', byTestId('download-chromium'));
  expect(await driver.text(byTestId('first-run'))).toContain('In Verdict’s app data folder');
  expect(await attribute(driver, byTestId('first-run-continue'), 'disabled')).not.toBeNull();

  // The pinned build appears in the app data folder (linked from Playwright's cache rather than
  // downloaded); "Download Chromium" then finds it installed and the screen turns ready.
  if (dataDir === undefined) throw new Error('no data directory');
  unlinkBrowser = provideBrowser(dataDir);
  await driver.click(byTestId('download-chromium'));
  const ready = await waitForText(driver, 'Chromium is ready', byTestId('browser-ready'));
  expect(ready).toContain('Chromium is ready');
  await waitFor(
    'the enabled Continue button',
    () => attribute(driver, byTestId('first-run-continue'), 'disabled'),
    (disabled) => disabled === null,
  );
  await driver.click(byTestId('first-run-continue'));
  await waitForText(driver, 'the app shell', byTestId('nav-dashboard'));
  await waitForGone(driver, 'the first-run screen', byTestId('first-run'));
  await waitForText(driver, 'the engine status "Running"', byTestId('engine-status'), (text) =>
    text.includes('Running'),
  );
  expect(app.visibleWindows() ?? []).toEqual([]);
});

test('attach run against a fixture the test started', async () => {
  const { driver } = running();
  if (attachFixture === undefined) throw new Error('no fixture');
  // No project chosen yet: the Dashboard offers attach mode.
  await waitForText(driver, 'the Dashboard', byTestId('dashboard'));
  const urlInput = 'input[aria-label="App URL"]';
  await waitForText(driver, 'the attach URL field', urlInput, () => true);
  await fill(driver, urlInput, attachFixture.url);
  await waitForText(driver, 'the loopback host line', byTestId('attach-host-line'));
  await submitForm(driver, urlInput);

  const health = await finishedRun(driver, 'Attach');
  expect(health).toMatch(/Health \d+/);
  const statuses = await testRows(driver);
  expect(statuses.length).toBeGreaterThan(0);
  expect(statuses).toContain('passed');
});

test('trusting a fixture workspace and a managed Quick run reach a finished report', async () => {
  const { driver } = running();
  await driver.click(byTestId('nav-dashboard'));
  await waitForText(driver, 'the Dashboard', byTestId('dashboard'));
  answerPicker(project);
  await driver.click(byTestId('choose-folder'));
  await waitForText(driver, 'the project card', byTestId('project-card'), (text) =>
    text.includes('probe-app'),
  );
  await waitForText(driver, 'the run line', byTestId('run-mode-line'), (text) =>
    text.includes('managed launch of'),
  );
  await driver.click(byTestId('run-verdict'));

  // Not trusted yet: the trust prompt names the folder and its scripts.
  const prompt = await waitForText(driver, 'the trust prompt', byTestId('trust-dialog'));
  expect(prompt).toContain('probe-app');
  await driver.click(byTestId('trust-and-launch'));

  const health = await finishedRun(driver, 'Managed launch');
  expect(health).toMatch(/Health \d+/);
  expect(await driver.text(byTestId('run-view'))).toContain('Quick');
  const statuses = await testRows(driver);
  expect(statuses.length).toBeGreaterThanOrEqual(2);
  expect(statuses.every((status) => status === 'passed')).toBe(true);
});

test('Settings › Trust and consent lists the workspace trust grant', async () => {
  const { driver } = running();
  await driver.click(byTestId('nav-settings'));
  await waitForText(driver, 'the trust history', byTestId('trust-history'));
  const rows = await waitFor(
    'the workspace trust row',
    () =>
      driver.evaluate<{ kind: string; text: string }[]>(
        `[...document.querySelectorAll('[data-testid="consent-row"]')].map((row) => ({
          kind: row.dataset.kind ?? '',
          text: row.textContent ?? '',
        }))`,
      ),
    (entries) =>
      entries.some((entry) => entry.kind === 'workspace_trust' && entry.text.includes('probe-app')),
  );
  const grant = rows.find((entry) => entry.kind === 'workspace_trust');
  expect(grant?.text).toContain('Workspace trust');
});

test('Share report writes report.html and report.json into the chosen folder', async () => {
  const { driver } = running();
  if (work === undefined) throw new Error('no work folder');
  const destination = join(work, 'shared');
  mkdirSync(destination);
  answerPicker(destination);

  await driver.click(byTestId('nav-run'));
  await finishedRun(driver, 'Managed launch');
  await driver.click(byTestId('share-report'));
  await waitForText(driver, 'the share dialog', byTestId('share-build'));
  await driver.click(byTestId('share-build'));
  const written = await savedFolder(driver, 'the saved report folder', (text) => text !== '');

  // The bundle is a new subfolder of the chosen folder, with both files.
  expect(relative(destination, written).startsWith('..')).toBe(false);
  const html = join(written, 'report.html');
  const json = join(written, 'report.json');
  expect(existsSync(html)).toBe(true);
  expect(existsSync(json)).toBe(true);
  expect(readFileSync(html, 'utf8')).toContain('<html');
  const report = JSON.parse(readFileSync(json, 'utf8')) as Record<string, unknown>;
  expect(Object.keys(report).length).toBeGreaterThan(0);

  // The shell remembers the folder: the next share goes there without asking (a picker would
  // now answer "cancelled").
  answerPicker('');
  await driver.click(byTestId('share-close'));
  await waitForGone(driver, 'the share dialog', byTestId('share-dialog'));
  await driver.click(byTestId('share-report'));
  await waitForText(driver, 'the remembered folder', byTestId('share-destination'), (text) =>
    text.includes(destination),
  );
  await driver.click(byTestId('share-build'));
  const again = await savedFolder(
    driver,
    'the second report folder',
    (text) => text !== '' && text !== written,
  );
  expect(relative(destination, again).startsWith('..')).toBe(false);
  expect(existsSync(join(again, 'report.html'))).toBe(true);
});
