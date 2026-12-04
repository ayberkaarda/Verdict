import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Tests import workspace packages by name; resolve them to their sources so no build is needed.
const alias = {
  '@verdict/shared': fromRoot('./packages/shared/src/index.ts'),
  '@verdict/core': fromRoot('./packages/core/src/index.ts'),
  '@verdict/cli': fromRoot('./packages/cli/src/index.ts'),
};

// Performance-acceptance tests (`*.timing.test.ts`) assert wall-clock bounds. They run in their
// own project, one file at a time in a single worker, so unrelated parallel load (browsers, builds)
// cannot push them over: `pnpm test:ts` excludes the project, `pnpm test:timing` runs only it.
const TIMING = '**/*.timing.test.{ts,tsx}';

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'shared',
          root: fromRoot('./packages/shared'),
          include: ['test/**/*.test.ts'],
          exclude: [TIMING],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'core',
          root: fromRoot('./packages/core'),
          include: ['test/**/*.test.ts'],
          exclude: [TIMING],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'cli',
          root: fromRoot('./packages/cli'),
          include: ['test/**/*.test.ts'],
          exclude: [TIMING],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'desktop',
          root: fromRoot('./apps/desktop'),
          include: ['test/**/*.test.{ts,tsx}'],
          exclude: [TIMING],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'timing',
          root: fromRoot('.'),
          include: [
            'packages/*/test/**/*.timing.test.ts',
            'apps/*/test/**/*.timing.test.{ts,tsx}',
          ],
          environment: 'node',
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
    ],
  },
});
