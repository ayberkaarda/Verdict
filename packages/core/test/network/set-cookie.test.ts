import { describe, expect, it } from 'vitest';
import { cookieHeader, parseSetCookie } from '../../src/network/set-cookie.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const URL_ = 'http://app.localhost:3000/account/settings';

describe('parseSetCookie', () => {
  it('stores a host-only session cookie under the response host and its default path', () => {
    expect(parseSetCookie('sid=abc; HttpOnly', URL_, NOW)).toEqual({
      name: 'sid',
      value: 'abc',
      domain: 'app.localhost',
      path: '/account',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
      expired: false,
    });
  });

  it('reads Domain, Path, Max-Age (over Expires), Secure and SameSite', () => {
    const cookie = parseSetCookie(
      'a=1; Expires=Wed, 01 Jan 2020 00:00:00 GMT; Max-Age=60; Domain=.localhost; Path=/x; Secure; SameSite=Strict',
      URL_,
      NOW,
    );
    expect(cookie).toMatchObject({
      domain: '.localhost',
      path: '/x',
      expires: NOW / 1000 + 60,
      secure: true,
      sameSite: 'Strict',
      expired: false,
    });
  });

  it('marks deletions and refuses a foreign Domain or a missing pair', () => {
    expect(parseSetCookie('a=; Max-Age=0', URL_, NOW)?.expired).toBe(true);
    expect(parseSetCookie('a=; Expires=Thu, 01 Jan 1970 00:00:00 GMT', URL_, NOW)?.expired).toBe(
      true,
    );
    expect(parseSetCookie('a=1; Domain=example.com', URL_, NOW)).toBeUndefined();
    expect(parseSetCookie('novalue', URL_, NOW)).toBeUndefined();
  });

  it('serialises the Cookie header', () => {
    expect(cookieHeader([])).toBeUndefined();
    expect(
      cookieHeader([
        { name: 'a', value: '1' },
        { name: 'b', value: '2' },
      ]),
    ).toBe('a=1; b=2');
  });
});
