import { defineConfig } from '@playwright/test';

// Desktop end-to-end tests: they drive the E2E build of the shell (hidden window), not a
// Playwright-launched browser. One app instance at a time.
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  reporter: 'list',
  outputDir: '../../../.orchestra/logs/e2e-results',
});
