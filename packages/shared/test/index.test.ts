import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, protocolVersionSchema } from '@verdict/shared';

describe('@verdict/shared', () => {
  it('validates the protocol version', () => {
    expect(protocolVersionSchema.safeParse(PROTOCOL_VERSION).success).toBe(true);
    expect(protocolVersionSchema.safeParse(PROTOCOL_VERSION + 1).success).toBe(false);
  });
});
