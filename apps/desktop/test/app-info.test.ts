import { describe, expect, it } from 'vitest';
import { APP_NAME } from '../src/app-info';

describe('@verdict/desktop renderer', () => {
  it('names the app', () => {
    expect(APP_NAME).toBe('Verdict');
  });
});
