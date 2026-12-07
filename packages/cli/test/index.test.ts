import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AuditConsentStore,
  createDefaultStages,
  createEngineHandlers,
  DbSettingsStore,
} from '@verdict/core';
import { CLI_VERSION, createProgram, openDataDirDatabase } from '@verdict/cli';
import * as consoleGuard from '../src/console-guard.js';

vi.mock('@verdict/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@verdict/core')>();
  return {
    ...core,
    createDefaultStages: vi.fn(core.createDefaultStages),
    createEngineHandlers: vi.fn(core.createEngineHandlers),
  };
});

vi.mock('../src/engine.js', async (importOriginal) => {
  const engine = await importOriginal<typeof import('../src/engine.js')>();
  return { ...engine, runEngine: () => Promise.reject(new Error('stop stdio test')) };
});

describe('@verdict/cli', () => {
  it('exposes the version', () => {
    const program = createProgram();
    expect(program.name()).toBe('verdict');
    expect(program.version()).toBe(CLI_VERSION);
  });

  it('documents and collects repeated audit registry flags for run', async () => {
    const program = createProgram();
    const run = program.commands.find((command) => command.name() === 'run');
    if (run === undefined) throw new Error('missing run command');
    expect(run.helpInformation()).toContain('--allow-audit-registry <origin>');
    const origins = ['https://registry.example.test', 'http://localhost:4873'];
    run.action(() => undefined);
    await program.parseAsync(
      ['run', '.', ...origins.flatMap((origin) => ['--allow-audit-registry', origin])],
      { from: 'user' },
    );
    expect(run.opts<{ allowAuditRegistry: string[] }>().allowAuditRegistry).toEqual(origins);
  });

  it('documents and collects repeated probe origin flags for run', async () => {
    const program = createProgram();
    const run = program.commands.find((command) => command.name() === 'run');
    if (run === undefined) throw new Error('missing run command');
    expect(run.helpInformation()).toContain('--allow-probes <origin>');
    const origins = ['http://LOCALHOST:3000/', 'https://[::1]:4100'];
    run.action(() => undefined);
    await program.parseAsync(
      ['run', '.', ...origins.flatMap((origin) => ['--allow-probes', origin])],
      { from: 'user' },
    );
    expect(run.opts<{ allowProbes: string[] }>().allowProbes).toEqual(origins);
  });

  it('documents and collects repeated probe origin flags for mcp', async () => {
    const program = createProgram();
    const mcp = program.commands.find((command) => command.name() === 'mcp');
    if (mcp === undefined) throw new Error('missing mcp command');
    expect(mcp.helpInformation()).toContain('--allow-probes <origin>');
    const origins = ['http://LOCALHOST:3000/', 'http://127.0.0.1:4100'];
    mcp.action(() => undefined);
    await program.parseAsync(['mcp', ...origins.flatMap((origin) => ['--allow-probes', origin])], {
      from: 'user',
    });
    expect(mcp.opts<{ allowProbes: string[] }>().allowProbes).toEqual(origins);
  });

  it('passes repeated MCP launch flags and stored consent to the scanner stage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-mcp-options-'));
    const redirect = vi
      .spyOn(consoleGuard, 'redirectConsoleToStderr')
      .mockImplementation(() => undefined);
    const stages = vi.mocked(createDefaultStages);
    try {
      const db = openDataDirDatabase(dir);
      try {
        new AuditConsentStore(new DbSettingsStore(db)).grant({
          projectPath: dir,
          registryOrigin: 'https://stored.example.test',
          packageManager: 'npm',
        });
      } finally {
        db.close();
      }
      const program = createProgram();
      const mcp = program.commands.find((command) => command.name() === 'mcp');
      expect(mcp?.helpInformation()).toContain('--allow-audit-registry <origin>');
      stages.mockImplementationOnce(({ scanner }) => {
        const consents = scanner?.auditConsents;
        expect(consents?.isConsented(dir, 'https://launch.example.test:443')).toBe(true);
        expect(consents?.isConsented(dir, 'http://localhost:4873')).toBe(true);
        expect(consents?.isConsented(dir, 'https://stored.example.test:443')).toBe(true);
        expect(consents?.isConsented(dir, 'https://launch.example.test:8443')).toBe(false);
        throw new Error('stop MCP startup test');
      });
      await expect(
        program.parseAsync(
          [
            'mcp',
            '--data-dir',
            dir,
            '--no-llm',
            '--allow-audit-registry',
            'https://LAUNCH.example.test/',
            '--allow-audit-registry',
            'http://localhost:4873',
          ],
          { from: 'user' },
        ),
      ).rejects.toThrow('stop MCP startup test');
    } finally {
      redirect.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers desktop stdio with OpenAPI and probe answer modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-stdio-options-'));
    const redirect = vi
      .spyOn(consoleGuard, 'redirectConsoleToStderr')
      .mockImplementation(() => undefined);
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const savedListeners = new Set(signals.flatMap((signal) => process.listeners(signal)));
    try {
      await expect(
        createProgram().parseAsync(['engine', '--stdio', '--data-dir', dir], { from: 'user' }),
      ).rejects.toThrow('stop stdio test');
      expect(createEngineHandlers).toHaveBeenCalledWith(
        expect.objectContaining({
          runs: expect.objectContaining({
            openApiApproval: 'answer',
            probeAuthorisation: 'answer',
          }) as unknown,
        }),
      );
    } finally {
      redirect.mockRestore();
      for (const signal of signals) {
        for (const listener of process.listeners(signal)) {
          if (!savedListeners.has(listener)) process.removeListener(signal, listener);
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('redirectConsoleToStderr', () => {
  it('routes console.log, info and debug to the given stream', async () => {
    const { redirectConsoleToStderr } = await import('@verdict/cli');
    const { PassThrough } = await import('node:stream');
    const saved = { log: console.log, info: console.info, debug: console.debug };
    const sink = new PassThrough();
    let out = '';
    sink.on('data', (c: Buffer) => (out += c.toString()));
    try {
      redirectConsoleToStderr(sink);
      console.log('a %d', 1);
      console.info('b');
      console.debug({ c: 2 });
    } finally {
      Object.assign(console, saved);
    }
    expect(out).toBe('a 1\nb\n{ c: 2 }\n');
  });
});
