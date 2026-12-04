import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  URL_CANDIDATE_MAX_LENGTH,
  isValidUrlPattern,
  matchUrlPattern,
  parseUrlPattern,
  UrlPatternSchema,
} from '@verdict/shared';

describe('URL pattern grammar', () => {
  it.each([
    '/',
    '/orders',
    '/orders/*',
    '/orders/*/items',
    '/**',
    '/orders/**',
    '/*/**',
    '/search?q=shoes',
    '/search?',
    '/a-b_c.d~e/%20/@x:y',
    '/search?q=a/b?c',
  ])('accepts %s', (pattern) => {
    expect(isValidUrlPattern(pattern)).toBe(true);
  });

  it.each([
    ['', 'empty'],
    ['orders', 'no leading slash'],
    ['//orders', 'empty segment'],
    ['/orders/', 'trailing slash'],
    ['/a//b', 'empty middle segment'],
    ['/a*b', 'partial wildcard'],
    ['/a*', 'partial wildcard at end'],
    ['/***', 'triple star'],
    ['/**/a', '"**" not at the end'],
    ['/**/**', 'two rest markers'],
    ['/a\\b', 'backslash'],
    ['/a b', 'space'],
    ['/a#b', 'fragment'],
    ['/a\u0001', 'control character'],
    ['/café', 'non-ASCII'],
    ['/a?q=1#x', 'hash in query'],
    ['/a?q 1', 'space in query'],
  ])('rejects %j (%s)', (pattern) => {
    expect(isValidUrlPattern(pattern)).toBe(false);
  });

  it('limits length to 200 characters', () => {
    const ok = `/${'a'.repeat(199)}`;
    expect(ok).toHaveLength(200);
    expect(isValidUrlPattern(ok)).toBe(true);
    expect(isValidUrlPattern(`${ok}b`)).toBe(false);
    expect(UrlPatternSchema.safeParse(`${ok}b`).success).toBe(false);
  });

  it('limits a pattern to 32 segments, counting a trailing "/**"', () => {
    expect(isValidUrlPattern('/a'.repeat(32))).toBe(true);
    expect(isValidUrlPattern('/a'.repeat(33))).toBe(false);
    expect(isValidUrlPattern(`${'/*'.repeat(31)}/**`)).toBe(true);
    expect(isValidUrlPattern(`${'/*'.repeat(32)}/**`)).toBe(false);
  });

  it('reports why a pattern is invalid', () => {
    const result = parseUrlPattern('/a*b');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/partial wildcard/);
  });
});

describe('URL pattern matching', () => {
  it.each([
    ['/', '/', true],
    ['/', '/a', false],
    ['/', '/?x=1', true],
    ['/orders', '/orders', true],
    ['/orders', '/orders/', false],
    ['/orders', '/Orders', false],
    ['/orders/*', '/orders/42', true],
    ['/orders/*', '/orders/42/items', false],
    ['/orders/*', '/orders/', false],
    ['/orders/*', '/orders', false],
    ['/orders/*/items', '/orders/42/items', true],
    ['/orders/**', '/orders', true],
    ['/orders/**', '/orders/', true],
    ['/orders/**', '/orders/42/items', true],
    ['/orders/**', '/ordersx', false],
    ['/**', '/', true],
    ['/**', '/anything/at/all', true],
    ['/*/**', '/', false],
    ['/*/**', '/a', true],
    ['/search', '/search?q=shoes', true],
    ['/search?q=shoes', '/search?q=shoes', true],
    ['/search?q=shoes', '/search?q=shoe', false],
    ['/search?q=shoes', '/search?q=shoes&x=1', false],
    ['/search?q=shoes', '/search', false],
    ['/search?', '/search', true],
    ['/search?', '/search?q=1', false],
    ['/search?q=*', '/search?q=x', false],
    ['/a', '/a#frag', true],
    ['/a', 'a', false],
    ['/a', '', false],
    ['/a', 'http://localhost/a', false],
  ])('%s vs %s -> %s', (pattern, candidate, expected) => {
    expect(matchUrlPattern(pattern, candidate)).toBe(expected);
  });

  it('accepts a parsed pattern', () => {
    const parsed = parseUrlPattern('/orders/*');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(matchUrlPattern(parsed.pattern, '/orders/1')).toBe(true);
  });

  it('never matches an invalid pattern', () => {
    expect(matchUrlPattern('/a*', '/a')).toBe(false);
  });

  it('never matches a candidate longer than 2048 characters', () => {
    const exact = `/${'a'.repeat(URL_CANDIDATE_MAX_LENGTH - 1)}`;
    expect(matchUrlPattern('/*', exact)).toBe(true);
    expect(matchUrlPattern('/*', `${exact}a`)).toBe(false);
    expect(matchUrlPattern('/**', `${exact}a`)).toBe(false);
  });
});

describe('URL pattern worst-case timing', () => {
  // 1 024 one-character segments: 2 048 characters, the longest accepted candidate.
  const candidate = '/a'.repeat(1024);

  function medianMs(pattern: string): number {
    for (let i = 0; i < 200; i += 1) matchUrlPattern(pattern, candidate);
    const samples: number[] = [];
    for (let i = 0; i < 101; i += 1) {
      const start = performance.now();
      matchUrlPattern(pattern, candidate);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return samples[50] ?? Number.POSITIVE_INFINITY;
  }

  it('has a 2048-character candidate', () => {
    expect(candidate).toHaveLength(2048);
  });

  it('32 "*" segments complete in under 1 ms', () => {
    const pattern = '/*'.repeat(32);
    expect(matchUrlPattern(pattern, candidate)).toBe(false);
    expect(medianMs(pattern)).toBeLessThan(1);
  });

  it('31 "*" segments plus "/**" complete in under 1 ms', () => {
    const pattern = `${'/*'.repeat(31)}/**`;
    expect(matchUrlPattern(pattern, candidate)).toBe(true);
    expect(medianMs(pattern)).toBeLessThan(1);
  });

  it('a long literal pattern completes in under 1 ms', () => {
    const pattern = '/a'.repeat(32);
    expect(matchUrlPattern(pattern, candidate)).toBe(false);
    expect(medianMs(pattern)).toBeLessThan(1);
  });
});
