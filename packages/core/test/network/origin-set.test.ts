import { describe, expect, it } from 'vitest';
import {
  destinationOrigin,
  normaliseOrigin,
  OriginError,
  OriginSet,
} from '../../src/network/index.js';

describe('normaliseOrigin', () => {
  it.each([
    ['HTTP://LocalHost:3000/x?y#z', 'http://localhost:3000'],
    ['http://localhost', 'http://localhost:80'],
    ['https://localhost', 'https://localhost:443'],
    ['http://localhost:80', 'http://localhost:80'],
    ['http://bücher.example:8080', 'http://xn--bcher-kva.example:8080'],
    ['http://[::1]:3000', 'http://[::1]:3000'],
    ['http://[0:0:0:0:0:0:0:1]:3000', 'http://[::1]:3000'],
    ['http://127.1:3000', 'http://127.0.0.1:3000'],
    ['http://0.0.0.0:5173', 'http://localhost:5173'],
    ['http://0:5173', 'http://localhost:5173'],
    ['http://[::]:5173', 'http://localhost:5173'],
  ])('%s -> %s', (input, expected) => {
    expect(normaliseOrigin(input)).toBe(expected);
  });

  it.each([
    'ftp://localhost',
    'ws://localhost',
    'file:///etc/passwd',
    'http://u:p@localhost',
    'localhost:3000',
    '',
  ])('rejects %j', (input) => {
    expect(() => normaliseOrigin(input)).toThrow(OriginError);
  });
});

describe('destinationOrigin', () => {
  it('never treats a bind-all address as a destination', () => {
    expect(destinationOrigin('http://0.0.0.0:5173/')).toBeNull();
    expect(destinationOrigin('http://[::]:5173/')).toBeNull();
    expect(destinationOrigin('http://0:5173/')).toBeNull();
  });

  it('maps WebSocket schemes to HTTP origins', () => {
    expect(destinationOrigin('ws://localhost:3000/socket')).toBe('http://localhost:3000');
    expect(destinationOrigin('wss://localhost/socket')).toBe('https://localhost:443');
  });

  it('rejects other schemes', () => {
    expect(destinationOrigin('ftp://localhost/')).toBeNull();
    expect(destinationOrigin('data:text/plain,x')).toBeNull();
  });
});

describe('OriginSet', () => {
  const set = new OriginSet(['http://0.0.0.0:5173', 'http://localhost:4000']);

  it('normalises 0.0.0.0 on insertion', () => {
    expect(set.list()).toEqual(['http://localhost:5173', 'http://localhost:4000']);
    expect(set.has('http://localhost:5173/page')).toBe(true);
  });

  it('never allows 0.0.0.0 or :: as a destination', () => {
    expect(set.has('http://0.0.0.0:5173/')).toBe(false);
    expect(set.has('http://[::]:5173/')).toBe(false);
  });

  it('compares scheme, host and port', () => {
    expect(set.has('http://localhost:5432/')).toBe(false);
    expect(set.has('https://localhost:5173/')).toBe(false);
    expect(set.has('http://127.0.0.1:5173/')).toBe(false);
    expect(set.has('http://LOCALHOST:4000/x')).toBe(true);
    expect(set.has('ws://localhost:4000/socket')).toBe(true);
    expect(set.has('not a url')).toBe(false);
  });

  it('fills default ports', () => {
    const web = new OriginSet(['http://localhost']);
    expect(web.has('http://localhost:80/')).toBe(true);
    expect(web.has('http://localhost/')).toBe(true);
    expect(web.has('http://localhost:8080/')).toBe(false);
  });

  describe('resolveAppPath', () => {
    const entry = 'http://localhost:5173';

    it('resolves a relative path on the entry origin', () => {
      const result = set.resolveAppPath('/orders/42?x=1', entry);
      expect(result.ok && result.url.href).toBe('http://localhost:5173/orders/42?x=1');
    });

    it('rejects network-path references that would leave the origin', () => {
      // Both resolve to a foreign host under WHATWG URL rules.
      expect(new URL('//evil.test/x', `${entry}/`).host).toBe('evil.test');
      expect(new URL('/\\evil.test', `${entry}/`).host).toBe('evil.test');
      for (const path of ['//evil.test/x', '/\\evil.test', '/a\\b', '/\t/evil.test']) {
        expect(set.resolveAppPath(path, entry)).toMatchObject({
          ok: false,
          reason: 'invalid_path',
        });
      }
    });

    it('rejects schemes and non-rooted paths', () => {
      for (const path of ['http://evil.test/', 'javascript:alert(1)', 'evil.test', '']) {
        expect(set.resolveAppPath(path, entry)).toMatchObject({
          ok: false,
          reason: 'invalid_path',
        });
      }
    });

    it('checks the resolved origin, not the entry', () => {
      expect(set.resolveAppPath('/', 'http://localhost:9999')).toMatchObject({
        ok: false,
        reason: 'origin_not_allowed',
      });
    });

    it('normalises a 0.0.0.0 entry origin', () => {
      const result = set.resolveAppPath('/', 'http://0.0.0.0:5173');
      expect(result.ok && result.url.origin).toBe('http://localhost:5173');
    });
  });
});
