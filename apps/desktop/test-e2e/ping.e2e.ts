import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { type RunningApp, launchApp, prepareDatabase } from './app';
import { waitFor } from './driver';
import { enterShell } from './flow';

// Phase 0 acceptance: renderer -> engine_call -> Rust shell -> sidecar -> core -> back, shown in
// the app, with the window never shown, against one database shared with the CLI.

let started: RunningApp | undefined;
let dataDir: string | undefined;

/** The running app; the scenarios never run when `beforeAll` failed to start it. */
function running(): RunningApp {
  if (started === undefined) {
    throw new Error('the app did not start');
  }
  return started;
}

test.beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-e2e-data-'));
  // The CLI creates and migrates the database first; the sidecar must open this same file.
  const database = prepareDatabase(dataDir);
  expect(database.tables.length).toBeGreaterThan(0);
  started = await launchApp(dataDir);
});

test.afterAll(async () => {
  // After a failed start there is nothing to stop: `launchApp` already cleaned up.
  await started?.stop();
  if (dataDir !== undefined) {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('the app is served from its own origin in a window that is never shown', async () => {
  const app = running();
  const { driver } = app;
  expect(await driver.url()).toMatch(new RegExp(`^${app.origin.replace(/[.]/g, '\\.')}/`));
  expect(await driver.evaluate<boolean>("'__TAURI_INTERNALS__' in window")).toBe(true);
  // Windows: no visible top-level window at all (`undefined` under Xvfb).
  expect(app.visibleWindows() ?? []).toEqual([]);
});

test('ping round trip through the shell, the sidecar and core', async () => {
  const { driver } = running();
  // A fresh data directory has no browser yet: the first-run screen comes first.
  await enterShell(driver);
  await waitFor(
    'the engine status "Running"',
    () => driver.text('[data-testid="engine-status"]'),
    (text) => text?.includes('Running') === true,
    60_000,
  );

  // The engine ping lives on the Settings screen.
  await driver.click('[data-testid="nav-settings"]');
  await waitFor(
    'the ping button',
    () => driver.text('[data-testid="ping-button"]'),
    (text) => text !== null,
    10_000,
  );
  await driver.click('[data-testid="ping-button"]');
  const result = await waitFor(
    'the ping reply',
    async () =>
      (await driver.text('[data-testid="ping-result"]')) ??
      (await driver.text('[data-testid="ping-error"]')),
    (text) => text !== null,
  );
  expect(result).toContain('Reply received');
  expect(result).toContain('message');
  expect(result).toContain('ping');
  expect(await driver.text('[data-testid="engine-failure"]')).toBeNull();

  // The sidecar opened the database the CLI prepared, in the data directory it was given.
  expect(existsSync(join(running().dataDir, 'verdict.db'))).toBe(true);
});

/** Wraps a permission probe so a platform that never answers yields 'no-answer' instead of hanging. */
function probe(expression: string): string {
  return `Promise.race([
    Promise.resolve().then(() => ${expression}),
    new Promise((resolve) => setTimeout(() => resolve('no-answer'), 5000)),
  ])`;
}

test('webview permission requests are denied by the shell', async () => {
  const { driver } = running();
  const notifications = await driver.evaluate<string>(
    probe("typeof Notification === 'undefined' ? 'denied' : Notification.requestPermission()"),
  );
  expect(notifications).toBe('denied');

  const media = await driver.evaluate<string>(
    probe(`navigator.mediaDevices === undefined
      ? 'NotAllowedError'
      : navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then(
          () => 'granted',
          (error) => error.name,
        )`),
  );
  if (process.platform === 'win32') {
    expect(['NotAllowedError', 'NotFoundError']).toContain(media);
  } else {
    // Without media devices (Xvfb) WebKitGTK may never ask; it must not grant.
    expect(media).not.toBe('granted');
  }

  const geolocation = await driver.evaluate<number | string>(
    probe(`new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        () => resolve('granted'),
        (error) => resolve(error.code),
        { timeout: 4000 },
      );
    })`),
  );
  if (process.platform === 'win32') {
    // 1 = PERMISSION_DENIED.
    expect(geolocation).toBe(1);
  } else {
    // Without a location service (Xvfb, no geoclue) WebKitGTK never asks; it must not grant.
    expect(geolocation).not.toBe('granted');
  }
});
