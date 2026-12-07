// The body heuristics run synchronously on bodies the app under test controls: on adversarial
// 1 MiB inputs each must finish well under a second (they read a bounded, line-capped prefix with
// linear patterns).

import { describe, expect, it } from 'vitest';
import {
  deniesAnonymous,
  looksLikeLoginPage,
  ownerFields,
  servesContent,
  shapeOf,
} from '../../../src/probes/checks/shared.js';
import { findStackTrace, loginRejected, rateLimitSignal } from '../../../src/probes/markers.js';
import { fakeResponse, ORIGIN } from './fakes.js';

const MIB = 1024 * 1024;
const fill = (unit: string): string => unit.repeat(Math.ceil(MIB / unit.length)).slice(0, MIB);

const HOSTILE = [
  fill(' at a in b'),
  fill('a'),
  fill('at a ('),
  fill('at a (b:1'),
  fill(' at a.b( in c:'),
  fill('<input '),
  fill('<input type '),
  fill('<title>'),
  fill('<'),
  fill('owner: '),
  fill('owner'),
  fill('C:\\a'),
  `C:\\${fill('a')}`,
  `/home/${fill('a.')}`,
  fill('a@'),
  fill('Traceback ('),
  fill('node_modules'),
  fill('\n'),
];

/** Elapsed milliseconds of `run`. */
function time(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('probe heuristics on hostile bodies', () => {
  it('finish each 1 MiB input well under a second', () => {
    const url = new URL(`${ORIGIN}/x`);
    for (const body of HOSTILE) {
      const html = fakeResponse('idor', url, {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body,
      });
      const json = fakeResponse('idor', url, {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body,
      });
      const attempt = { status: 200, headers: {}, text: body };
      const checks: (() => unknown)[] = [
        () => findStackTrace(body),
        () => looksLikeLoginPage(body),
        () => servesContent(html),
        () => shapeOf(html),
        () => shapeOf(json),
        () => ownerFields(html),
        () => ownerFields(json),
        () => deniesAnonymous(html, '/login'),
        () => rateLimitSignal(attempt),
        () => loginRejected(attempt, `${ORIGIN}/login`),
      ];
      for (const check of checks) {
        const elapsed = time(check);
        expect(elapsed, `${body.slice(0, 16)}…`).toBeLessThan(250);
      }
    }
  });

  it('still recognise ordinary stack traces', () => {
    expect(
      findStackTrace(
        'TypeError: x\n    at parse (file:///srv/app/a.mjs:1:2)\n    at run (file:///srv/app/a.mjs:3:4)',
      ),
    ).toBe('Node.js stack frames');
    expect(
      findStackTrace('   at Shop.Orders.Get(Int32 id) in C:\\src\\Shop\\Orders.cs:line 42'),
    ).toBe('.NET stack frame');
    expect(findStackTrace('Traceback (most recent call last):')).toBe('Python traceback');
    expect(findStackTrace('at com.shop.Orders.get(Orders.java:42)')).toBe('Java stack frame');
    expect(findStackTrace('see /srv/app/server.py:12 for details')).toBe(
      'absolute source path with line number',
    );
    expect(findStackTrace('error in C:\\work\\shop\\server.js:12')).toBe(
      'absolute source path with line number',
    );
    expect(findStackTrace('at x (C:\\work\\node_modules\\lib\\a.js)')).toBe('node_modules path');
    expect(findStackTrace('<p>Invalid product id.</p>')).toBeNull();
  });
});
