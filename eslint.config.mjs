// @ts-check
import { builtinModules } from 'node:module';
import eslint from '@eslint/js';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { importX } from 'eslint-plugin-import-x';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const nodeBuiltins = builtinModules.filter((name) => !name.startsWith('_'));

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'target/**',
      'apps/desktop/src-tauri/**',
      // Standalone demo apps with their own tooling.
      'fixtures/**',
      // Local, untracked tooling folders.
      '.orchestra/**',
      '.claude/**',
      '.worktrees/**',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  importX.flatConfigs.typescript,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['eslint.config.mjs'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'import-x': importX },
    settings: {
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          alwaysTryTypes: true,
          project: 'tsconfig.json',
        }),
      ],
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'import-x/no-cycle': ['error', { ignoreExternal: true }],
      'import-x/no-self-import': 'error',
      'import-x/no-duplicates': 'error',
    },
  },
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  // Node packages and tooling.
  {
    files: ['packages/**/*.ts', '*.ts', 'apps/desktop/vite.config.ts'],
    languageOptions: { globals: globals.node },
  },
  // The engine and the contract stay independent of the desktop shell.
  {
    files: ['packages/core/**/*.ts', 'packages/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@tauri-apps/*'],
              message: 'The engine and the contract must not depend on the desktop shell.',
            },
          ],
        },
      ],
    },
  },
  // The renderer runs in a webview without Node: no engine, no built-ins, no Node globals.
  {
    files: ['apps/desktop/src/**/*.{ts,tsx}', 'apps/desktop/test/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat['recommended-latest']],
    languageOptions: { globals: globals.browser },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@verdict/core',
              message: 'The renderer talks to the engine only through engine_call.',
            },
            ...nodeBuiltins.map((name) => ({
              name,
              message: 'Node built-ins are not available in the renderer.',
            })),
          ],
          patterns: [
            { group: ['@verdict/core/*'], message: 'The renderer must not import the engine.' },
            { group: ['node:*'], message: 'Node built-ins are not available in the renderer.' },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'The renderer has no Node process.' },
        { name: 'require', message: 'The renderer has no CommonJS require.' },
        { name: 'module', message: 'The renderer has no CommonJS module.' },
        { name: 'Buffer', message: 'The renderer has no Node Buffer.' },
        { name: '__dirname', message: 'The renderer has no Node paths.' },
        { name: '__filename', message: 'The renderer has no Node paths.' },
        { name: 'global', message: 'Use globalThis.' },
      ],
    },
  },
);
