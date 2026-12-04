import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@verdict/shared';
import { getEngineInfo } from '@verdict/core';

describe('@verdict/core', () => {
  it('reports the shared protocol version', () => {
    expect(getEngineInfo()).toEqual({ name: 'verdict-engine', protocolVersion: PROTOCOL_VERSION });
  });
});
