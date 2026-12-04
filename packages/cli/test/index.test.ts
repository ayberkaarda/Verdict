import { describe, expect, it } from 'vitest';
import { CLI_VERSION, createProgram } from '@verdict/cli';

describe('@verdict/cli', () => {
  it('exposes the version', () => {
    const program = createProgram();
    expect(program.name()).toBe('verdict');
    expect(program.version()).toBe(CLI_VERSION);
  });
});
