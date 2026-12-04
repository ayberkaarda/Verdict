import { describe, expect, it } from 'vitest';
import { hostPinArgs } from '../../src/browser/pool.js';

describe('hostPinArgs', () => {
  it('maps each pinned name to its verified address in the browser resolver', () => {
    expect(hostPinArgs(undefined)).toEqual([]);
    expect(hostPinArgs({ 'app.localhost': '127.0.0.1', 'api.localhost': '::1' })).toEqual([
      '--host-resolver-rules=MAP app.localhost 127.0.0.1, MAP api.localhost [::1]',
    ]);
  });

  it('refuses values that could inject other resolver rules', () => {
    expect(() => hostPinArgs({ 'a.localhost, MAP * 203.0.113.7': '127.0.0.1' })).toThrow();
    expect(() => hostPinArgs({ 'a.localhost': '127.0.0.1, MAP * 203.0.113.7' })).toThrow();
  });
});
