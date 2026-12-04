import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@verdict/shared';
import { ENGINE_VERSION, getEngineInfo } from '@verdict/core';

describe('@verdict/core', () => {
  it('reports the shared protocol version', () => {
    expect(getEngineInfo()).toEqual({ name: 'verdict-engine', protocolVersion: PROTOCOL_VERSION });
  });

  it('takes ENGINE_VERSION from its package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(ENGINE_VERSION).toBe(pkg.version);
  });
});
