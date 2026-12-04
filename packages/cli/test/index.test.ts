import { describe, expect, it } from 'vitest';
import { CLI_VERSION, createProgram } from '@verdict/cli';

describe('@verdict/cli', () => {
  it('exposes the version', () => {
    const program = createProgram();
    expect(program.name()).toBe('verdict');
    expect(program.version()).toBe(CLI_VERSION);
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
