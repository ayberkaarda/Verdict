import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Tests import workspace packages by name; resolve them to their sources so no build is needed.
const alias = {
  '@verdict/shared': fromRoot('./packages/shared/src/index.ts'),
  '@verdict/core': fromRoot('./packages/core/src/index.ts'),
  '@verdict/cli': fromRoot('./packages/cli/src/index.ts'),
};

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'shared',
          root: fromRoot('./packages/shared'),
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'core',
          root: fromRoot('./packages/core'),
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'cli',
          root: fromRoot('./packages/cli'),
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'desktop',
          root: fromRoot('./apps/desktop'),
          include: ['test/**/*.test.{ts,tsx}'],
          environment: 'node',
        },
      },
    ],
  },
});
