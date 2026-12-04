import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDatabase } from '../../src/db/database.js';
import { projects } from '../../src/db/schema.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import {
  analyzeProject,
  computeFingerprint,
  detectWorkspace,
  extractRoutes,
  planLaunch,
} from '../../src/project/index.js';

const root = fileURLToPath(new URL('./fixtures/discovery', import.meta.url));
const manifest = (value: object): string => JSON.stringify(value);

// Keep fixture manifests inert and let the normal discovery path read the logical names.
async function fixtureFiles() {
  const policy = await PathPolicy.create(root);
  return {
    async listDir(path: string) {
      return (await policy.listDir(path)).map((name) => name.replace(/\.fixture$/, ''));
    },
    async readFile(path: string) {
      try {
        return await policy.readFile(path);
      } catch (error) {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error;
        return policy.readFile(`${path}.fixture`);
      }
    },
  };
}

function virtualFiles(entries: Record<string, string>, reverse = false) {
  const normalized = (path: string): string => relative(root, path).split(sep).join('/');
  return {
    readFile(path: string) {
      const file = normalized(path);
      if (Object.hasOwn(entries, file)) return Promise.resolve(entries[file] ?? '');
      return Promise.reject(Object.assign(new Error(`Absent fixture file ${file}`), { code: 'ENOENT' }));
    },
    listDir(path: string) {
      const dir = normalized(path);
      const prefix = dir === '' ? '' : `${dir}/`;
      const names = new Set<string>();
      for (const file of Object.keys(entries)) {
        if (!file.startsWith(prefix)) continue;
        const name = file.slice(prefix.length).split('/')[0];
        if (name) names.add(name);
      }
      return Promise.resolve(reverse ? [...names].reverse() : [...names]);
    },
  };
}

describe('detectWorkspace', () => {
  it('detects a single application and prioritizes a lockfile over a conflicting declaration', async () => {
    const files = virtualFiles({ 'package.json': manifest({ packageManager: 'yarn@4.0.0' }), 'bun.lock': '' });
    await expect(detectWorkspace(root, files)).resolves.toEqual({ kind: 'single', packageManager: 'bun', workspaces: [] });
  });

  it('finds pnpm globs and excludes packages in the negative patterns', async () => {
    const files = virtualFiles({
      'package.json': '{}',
      'pnpm-lock.yaml': 'lockfileVersion: 9.0',
      'pnpm-workspace.yaml': "packages:\n  - 'apps/**' # apps\n  - '!apps/internal/**'\ncatalog:\n  vite: ^6\n",
      'apps/web/package.json': '{}',
      'apps/team/api/package.json': '{}',
      'apps/internal/ignored/package.json': '{}',
      'unlisted/package.json': '{}',
    });
    await expect(detectWorkspace(root, files)).resolves.toEqual({
      kind: 'multi', packageManager: 'pnpm', workspaces: ['apps/team/api', 'apps/web'],
    });
  });

  it.each([{ workspaces: ['apps/*'] }, { workspaces: { packages: ['apps/*'] } }])('reads package.json workspaces ($workspaces)', async ({ workspaces }) => {
    const files = virtualFiles({
      'package.json': manifest({ workspaces }),
      'package-lock.json': '{}',
      'apps/web/package.json': '{}',
      'apps/docs/README.md': '# No package here',
    });
    await expect(detectWorkspace(root, files)).resolves.toEqual({ kind: 'multi', packageManager: 'npm', workspaces: ['apps/web'] });
  });

  it.each(['concurrently "npm run api" "npm run web"', 'npm-run-all --parallel dev:*', 'turbo run dev build'])('uses the orchestration script %s', async (dev) => {
    const files = virtualFiles({
      'package.json': manifest({ name: 'root', scripts: { dev }, workspaces: ['apps/*'] }),
      'apps/web/package.json': manifest({ name: 'web', scripts: { dev: 'vite --port 3910' }, devDependencies: { vite: '*' } }),
    });
    await expect(detectWorkspace(root, files)).resolves.toMatchObject({ kind: 'root-script' });
    expect(planLaunch(await analyzeProject(root, files))).toEqual({
      kind: 'root-script', entryService: 'root', services: [{
        name: 'root', cwd: root, command: { pm: 'npm', verb: 'run', script: 'dev' },
        expectedPort: 3910, expectedPortSource: 'flag', healthPath: '/', servesHtml: true,
      }],
    });
  });

  it('finds conventional package directories when Turbo is the only workspace marker', async () => {
    const files = virtualFiles({
      'turbo.json': '{"tasks":{"dev":{"cache":false}}}',
      'apps/web/package.json': '{}',
      'packages/api/package.json': '{}',
      'tools/helper/package.json': '{}',
    });
    await expect(detectWorkspace(root, files)).resolves.toMatchObject({
      kind: 'multi', workspaces: ['apps/web', 'packages/api'],
    });
  });
});

describe('extractRoutes', () => {
  it('extracts framework routes with their source and line through PathPolicy', async () => {
    const result = await extractRoutes(root, await fixtureFiles());
    expect(result.status).toBe('ok');
    expect(result.routes.map(({ path, source, method, line }) => [source, path, method, line])).toEqual([
      ['express', '/health', 'GET', 4],
      ['express', '/orders', 'GET', 5],
      ['express', '/orders', 'POST', 5],
      ['fastify', '/fastify', 'GET', 4],
      ['fastify', '/fastify/status', 'GET', 5],
      ['fastify', '/fastify/status', 'HEAD', 5],
      ['hono', '/hono', 'GET', 4],
      ['laravel', '/api/orders/{id}', 'POST', 3],
      ['laravel', '/laravel', 'GET', 3],
      ['nestjs', '/nest/orders/:id', 'GET', 5],
      ['nestjs', '/nest/orders', 'POST', 8],
      ['nextjs-app', '/products/[id]', undefined, 1],
      ['nextjs-app', '/api/status', 'GET', 1],
      ['nextjs-pages', '/old', undefined, 1],
      ['rails', '/', 'GET', 2],
      ['rails', '/rails/:id', 'GET', 3],
      ['vue-router', '/vue', undefined, 3],
      ['vue-router', '/vue/:id', undefined, 3],
      ['react-router', '/account', undefined, 3],
      ['react-router', '/account/settings', undefined, 3],
      ['react-router', '/store', undefined, 9],
      ['react-router', '/store/products/:id', undefined, 10],
      ['react-router', '/login', undefined, 12],
    ]);
    expect(result.routes.find(({ path }) => path === '/health')?.file).toBe('apps/api/server.js');
  });

  it('returns unknown for unsupported frameworks without parsing their sources', async () => {
    const files = virtualFiles({ 'package.json': '{"dependencies":{"other-framework":"*"}}', 'broken.ts': 'const = app.get(' });
    await expect(extractRoutes(root, files)).resolves.toEqual({ status: 'unknown', routes: [] });
  });

  it('keeps valid routes when a supported project has a malformed source file', async () => {
    const files = virtualFiles({ 'package.json': '{"dependencies":{"express":"*"}}', 'broken.ts': 'const = app.get(', 'server.ts': "app.get('/ok', handler);" });
    await expect(extractRoutes(root, files)).resolves.toMatchObject({ status: 'ok', routes: [{ path: '/ok' }] });
  });
});

describe('analyzeProject', () => {
  it('discovers login and credential hints, OpenAPI, and the frontend/API launch plan', async () => {
    const analysis = await analyzeProject(root, await fixtureFiles());
    expect(analysis).toMatchObject({
      hasAuth: true,
      demoCredentialHints: ['admin@', 'password', 'test@'],
      openApiCandidates: ['apps/api/openapi.yaml'],
    });
    expect(planLaunch(analysis)).toEqual({
      kind: 'multi', entryService: 'web', services: [
        { name: 'api', cwd: join(root, 'apps/api'), command: { pm: 'npm', verb: 'start' }, expectedPort: 4100, expectedPortSource: 'script-env', healthPath: '/health', servesHtml: false },
        { name: 'web', cwd: join(root, 'apps/web'), command: { pm: 'npm', verb: 'run', script: 'dev' }, expectedPort: 5178, expectedPortSource: 'config', healthPath: '/', servesHtml: true },
      ],
    });
  });

  it.each([
    { dev: 'concurrently -k -n api,web "pnpm --dir api dev" "pnpm --dir web dev"' },
    { dev: 'npm-run-all --parallel dev:*', 'dev:api': 'pnpm --dir api dev', 'dev:web': 'pnpm --dir web dev' },
    { dev: 'turbo run dev' },
  ])('plans separate workspace services for $dev', async (scripts) => {
    const files = virtualFiles({
      'package.json': manifest({ name: 'root', scripts, devDependencies: { vite: '*' } }),
      'pnpm-workspace.yaml': 'packages:\n  - web\n  - api\n',
      'web/package.json': manifest({ name: 'fixture-web', scripts: { dev: 'vite' }, devDependencies: { vite: '*' } }),
      'api/package.json': manifest({ name: 'fixture-api', scripts: { dev: 'node server.js' }, dependencies: { express: '*' } }),
      'api/server.js': [
        "import express from 'express';",
        'const app = express();',
        "app.get('/health', (_req, res) => res.send('ok'));",
        'app.listen(4100);',
      ].join('\n'),
    });
    await expect(detectWorkspace(root, files)).resolves.toMatchObject({ kind: 'multi' });
    expect(planLaunch(await analyzeProject(root, files))).toEqual({
      kind: 'multi', entryService: 'fixture-web', services: [
        { name: 'fixture-api', cwd: join(root, 'api'), command: { pm: 'pnpm', verb: 'run', script: 'dev' }, expectedPort: 4100, expectedPortSource: 'source', healthPath: '/health', servesHtml: false },
        { name: 'fixture-web', cwd: join(root, 'web'), command: { pm: 'pnpm', verb: 'run', script: 'dev' }, expectedPort: 5173, expectedPortSource: 'framework-default', healthPath: '/', servesHtml: true },
      ],
    });
  });

  it('uses the scripts named by root start and skips workspaces outside the fan-out', async () => {
    const files = virtualFiles({
      'package.json': manifest({ scripts: { start: 'concurrently "npm start -w api" "npm -w web run dev"' }, workspaces: ['api', 'web', 'lib'] }),
      'api/package.json': manifest({ scripts: { dev: 'node watch.js', start: 'node server.js' } }),
      'web/package.json': manifest({ scripts: { dev: 'vite' }, devDependencies: { vite: '*' } }),
      'lib/package.json': '{}',
    });
    expect(planLaunch(await analyzeProject(root, files))).toMatchObject({
      kind: 'multi', entryService: 'web', services: [
        { name: 'api', command: { pm: 'npm', verb: 'start' } },
        { name: 'web', command: { pm: 'npm', verb: 'run', script: 'dev' } },
      ],
    });
  });

  it.each([
    { dev: 'concurrently "pnpm --dir api dev" "pnpm --dir web dev"', apiScripts: {} },
    { dev: 'pnpm run setup && concurrently "pnpm --dir api dev" "pnpm --dir web dev"', apiScripts: { dev: 'node server.js' } },
    { dev: 'concurrently "pnpm --dir api dev" "pnpm --dir web dev" "pnpm run setup"', apiScripts: { dev: 'node server.js' } },
    { dev: 'turbo run dev', apiScripts: { dev: 'node server.js' }, turbo: '{"tasks":{"dev":{"dependsOn":["build"]}}}' },
  ])('keeps root orchestration for $dev when it cannot launch every target directly', async ({ dev, apiScripts, turbo }) => {
    const files = virtualFiles({
      'package.json': manifest({ name: 'root', scripts: { dev, setup: 'node setup.js' } }),
      'pnpm-workspace.yaml': 'packages:\n  - web\n  - api\n',
      'api/package.json': manifest({ scripts: apiScripts, dependencies: { express: '*' } }),
      'web/package.json': manifest({ scripts: { dev: 'vite' }, devDependencies: { vite: '*' } }),
      ...(turbo !== undefined ? { 'turbo.json': turbo } : {}),
    });
    await expect(detectWorkspace(root, files)).resolves.toMatchObject({ kind: 'root-script' });
    expect(planLaunch(await analyzeProject(root, files))).toEqual({
      kind: 'root-script', entryService: 'root', services: [{
        name: 'root', cwd: root, command: { pm: 'pnpm', verb: 'run', script: 'dev' },
        expectedPort: 5173, expectedPortSource: 'framework-default', healthPath: '/', servesHtml: true,
      }],
    });
  });

  it('recognizes Next configuration, a README-listed script, and a configured port', async () => {
    const files = virtualFiles({
      'package.json': '{"scripts":{"serve:dev":"next dev"}}',
      'README.md': 'Start the app with `npm run serve:dev`.',
      'next.config.mjs': 'export default {};',
      'app/login/page.tsx': 'export default function Login() { return <form />; }',
      '.env.local': 'PORT=3400',
    });
    const analysis = await analyzeProject(root, files);
    expect(analysis).toMatchObject({
      frameworks: ['nextjs'],
      hasAuth: false,
      routes: [{ path: '/login', source: 'nextjs-app' }],
    });
    expect(planLaunch(analysis)).toMatchObject({
      kind: 'single',
      services: [{
        command: { pm: 'npm', verb: 'run', script: 'serve:dev' },
        expectedPort: 3400,
        expectedPortSource: 'dotenv',
        servesHtml: true,
      }],
    });
  });

  it('uses the matching database cache and refreshes it after a route changes', async () => {
    const database = createDatabase({ filePath: ':memory:' });
    const entries = {
      'package.json': '{"scripts":{"dev":"node server.js"},"dependencies":{"express":"*"}}',
      'server.js': "app.get('/first', handler);",
    };
    const deps = { ...virtualFiles(entries), db: database.db };
    try {
      const first = await analyzeProject(root, deps);
      const savedPlan = JSON.stringify({ kind: 'single', entryService: 'edited', services: [] });
      database.db.update(projects).set({
        analysisJson: JSON.stringify({ ...first, demoCredentialHints: ['cached'] }),
        launchPlanJson: savedPlan,
      }).where(eq(projects.path, root)).run();

      const cached = await analyzeProject(root, deps);
      expect(cached.demoCredentialHints).toEqual(['cached']);
      expect(planLaunch(cached)).toEqual(planLaunch(first));

      entries['server.js'] = "app.get('/second', handler);";
      const updated = await analyzeProject(root, deps);
      expect(updated.fingerprint).not.toBe(first.fingerprint);
      expect(updated.routes).toMatchObject([{ path: '/second' }]);
      expect(database.db.select().from(projects).all()).toMatchObject([
        { fingerprint: updated.fingerprint, analysisJson: JSON.stringify(updated), launchPlanJson: savedPlan },
      ]);
    } finally {
      database.close();
    }
  });
});

describe('computeFingerprint', () => {
  const baseline = {
    'package.json': '{"workspaces":["apps/*"]}',
    'package-lock.json': '{}',
    'apps/api/package.json': '{"dependencies":{"express":"*"}}',
    'apps/api/server.js': "app.get('/before', handler);",
    'apps/api/.env': 'PORT=4100',
    'apps/api/vite.config.ts': 'export default { server: { port: 5173 } };',
  };

  it('is stable across listing orders and agrees with project analysis', async () => {
    const first = await computeFingerprint(root, virtualFiles(baseline));
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(await computeFingerprint(root, virtualFiles(baseline, true))).toBe(first);
    expect((await analyzeProject(root, virtualFiles(baseline))).fingerprint).toBe(first);
  });

  it.each(Object.keys(baseline))('changes when %s changes', async (file) => {
    const first = await computeFingerprint(root, virtualFiles(baseline));
    const edited = { ...baseline, [file]: 'changed' };
    expect(await computeFingerprint(root, virtualFiles(edited))).not.toBe(first);
  });
});
