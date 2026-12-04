import { describe, expect, it } from 'vitest';
import { logUrl, redactSequence } from '../../src/browser/redaction.js';
import { createRedactor } from '../../src/security/index.js';

const SECRET = 'seq-Secret-Value-4b7e19d2';
const redactor = createRedactor({ dynamicSecrets: [SECRET] });

describe('redactSequence', () => {
  it('masks a secret split across entries and keeps the entry boundaries', () => {
    const out = redactSequence(
      ['part ', SECRET.slice(0, 9), `${SECRET.slice(9)} end`, 'next'],
      redactor,
    );
    expect(out).toHaveLength(4);
    expect(out.join('')).toBe('part [REDACTED:dynamic] endnext');
    expect(out[0]).toBe('part ');
    expect(out[1]).toBe('[REDACTED:dynamic]');
    expect(out[2]).toBe(' end');
    expect(out[3]).toBe('next');
  });

  it('gives a secret that starts on a boundary to the entry it starts in', () => {
    expect(redactSequence(['a ', `${SECRET} b`], redactor)).toEqual(['a ', '[REDACTED:dynamic] b']);
    expect(redactSequence([SECRET, ' tail'], redactor)).toEqual(['[REDACTED:dynamic]', ' tail']);
    expect(redactSequence(['x', SECRET], redactor)).toEqual(['x', '[REDACTED:dynamic]']);
  });

  it('leaves unrelated entries unchanged', () => {
    expect(redactSequence(['Error: something failed', 'hello world'], redactor)).toEqual([
      'Error: something failed',
      'hello world',
    ]);
  });
});

describe('logUrl', () => {
  it('redacts before it caps and drops credentials', () => {
    const base = 'http://user:pw@127.0.0.1:3000/x?p=';
    const url = `${base}${'a'.repeat(2048 - base.length + 'user:pw@'.length - 10)}${SECRET}`;
    const logged = logUrl(url, redactor);
    expect(logged.length).toBeLessThanOrEqual(2048);
    expect(logged).not.toContain(SECRET.slice(0, 10));
    expect(logged).not.toContain('user:pw');
  });
});
