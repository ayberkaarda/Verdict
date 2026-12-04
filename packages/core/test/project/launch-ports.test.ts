import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeProject, planLaunch, type LaunchService } from '../../src/project/index.js';

const viteConfig = 'export default { server: { port: 3500 }, preview: { port: 3501 } };';

async function serviceFor(
  dev: string,
  framework: string,
  files: Record<string, string> = {},
): Promise<LaunchService> {
  const root = await mkdtemp(join(tmpdir(), 'verdict-ports-'));
  try {
    const manifest = JSON.stringify({ scripts: { dev }, dependencies: { [framework]: '*' } });
    for (const [file, content] of Object.entries({ 'package.json': manifest, ...files })) {
      const path = join(root, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    const [service] = planLaunch(await analyzeProject(root)).services;
    if (!service) throw new Error(`No service for ${dev}`);
    return service;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('expected launch ports', () => {
  it.each([
    ['cross-env PORT=3400 vite --port 3300', 'vite'],
    ['cross-env PORT=3400 next dev -p 3300', 'next'],
    ['cross-env PORT=3400 vite --port=3300', 'vite'],
  ])('prefers the literal CLI flag in %s', async (command, framework) => {
    expect(await serviceFor(command, framework, { 'vite.config.ts': viteConfig, '.env': 'PORT=3600' }))
      .toMatchObject({ expectedPort: 3300, expectedPortSource: 'flag' });
  });

  it.each(['cross-env PORT=3499 vite --port ${WEB_PORT:-3400}', 'cross-env PORT=3400 vite'])(
    'prefers the script environment in %s',
    async (command) => {
      expect(await serviceFor(command, 'vite', { 'vite.config.ts': viteConfig, '.env': 'PORT=3600' }))
        .toMatchObject({ expectedPort: 3400, expectedPortSource: 'script-env' });
    },
  );

  it('uses the environment override consumed by the Vite config', async () => {
    const config = 'export default { server: { port: Number(process.env.WEB_PORT ?? 3500) } };';
    expect(await serviceFor('cross-env API_PORT=3501 WEB_PORT=3400 vite', 'vite', { 'vite.config.ts': config }))
      .toMatchObject({ expectedPort: 3400, expectedPortSource: 'script-env' });
  });

  it.each([
    { command: 'vite', expectedPort: 3500 },
    { command: 'vite preview', expectedPort: 3501 },
  ])('uses the config section for $command before dotenv', async ({ command, expectedPort }) => {
    expect(await serviceFor(command, 'vite', { 'vite.config.ts': viteConfig, '.env': 'PORT=3600' }))
      .toMatchObject({ expectedPort, expectedPortSource: 'config' });
  });

  it.each([
    { development: undefined, expectedPort: 3600 },
    { development: 'export PORT="3601" # local dev', expectedPort: 3601 },
  ])('uses the applicable dotenv port $expectedPort before the entry fallback', async ({ development, expectedPort }) => {
    expect(await serviceFor('node server.js', 'express', {
      'server.js': 'app.listen(Number(process.env.PORT ?? 3700));',
      '.env': 'PORT=3600',
      ...(development === undefined ? {} : { '.env.development': development }),
    })).toMatchObject({ expectedPort, expectedPortSource: 'dotenv' });
  });

  it.each([
    ['express', 'app.listen(3700);'],
    ['express', 'app.listen(process.env.API_PORT ?? 3700);'],
    ['fastify', 'server.listen({ host: "localhost", port: Number(process.env.API_PORT ?? 3700) });'],
  ])('reads the %s listener from the TypeScript entry behind a build output', async (framework, source) => {
    expect(await serviceFor('tsc -p tsconfig.json && node --enable-source-maps dist/server.js', framework, {
      'src/server.ts': `// app.listen(3900);\nconst unrelated = process.env.PORT ?? 3902;\n${source}`,
      'src/unrelated.ts': 'app.listen(3901);',
    })).toMatchObject({ expectedPort: 3700, expectedPortSource: 'source' });
  });

  it.each([
    { command: 'vite', framework: 'vite', expectedPort: 5173 },
    { command: 'vite preview', framework: 'vite', expectedPort: 4173 },
    { command: 'next dev', framework: 'next', expectedPort: 3000 },
  ])('uses the framework default for $command', async ({ command, framework, expectedPort }) => {
    expect(await serviceFor(command, framework)).toMatchObject({ expectedPort, expectedPortSource: 'framework-default' });
  });

  it('uses the preview default when only the Vite dev server is configured', async () => {
    const config = 'export default { server: { port: 3500 } };';
    expect(await serviceFor('vite preview', 'vite', { 'vite.config.ts': config }))
      .toMatchObject({ expectedPort: 4173, expectedPortSource: 'framework-default' });
  });

  it('omits the port when the entry only has a dynamic setting', async () => {
    const service = await serviceFor('node server.js', 'express', {
      'server.js': 'app.listen(process.env.API_PORT);',
      '.env.example': 'PORT=3600',
    });
    expect(service.expectedPortSource).toBe('none');
    expect(service).not.toHaveProperty('expectedPort');
  });

  it('detects the actual web and API ports from the Vite and Express fixture', async () => {
    const root = fileURLToPath(new URL('../../../../fixtures/vite-express', import.meta.url));
    const plan = planLaunch(await analyzeProject(root));
    expect(plan).toMatchObject({
      kind: 'multi', entryService: 'verdict-fixture-web', services: [
        { name: 'verdict-fixture-api', expectedPort: 3201, expectedPortSource: 'source' },
        { name: 'verdict-fixture-web', expectedPort: 3200, expectedPortSource: 'config' },
      ],
    });
  });

  it('detects the port passed to Next by the Next fixture wrapper', async () => {
    const root = fileURLToPath(new URL('../../../../fixtures/next-app', import.meta.url));
    expect(planLaunch(await analyzeProject(root))).toMatchObject({
      kind: 'single', services: [
        { name: 'verdict-fixture-next-app', expectedPort: 3100, expectedPortSource: 'source' },
      ],
    });
  });
});
