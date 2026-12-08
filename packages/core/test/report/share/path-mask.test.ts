import { describe, expect, it } from 'vitest';
import { PATH_MASK, createPathMasker } from '../../../src/report/share/path-mask.js';

const M = PATH_MASK;

describe('shared report path masking', () => {
  const mask = createPathMasker([
    String.raw`C:\Users\Jane Doe`,
    '/home/jane doe',
    String.raw`D:\Work Spaces\Client App`,
  ]);

  it('masks whole paths that contain spaces, whatever precedes them', () => {
    const cases: [string, string][] = [
      [String.raw`C:\Users\Jane Doe\Secret Client\app`, M],
      ['/home/jane doe/Secret Client/app', M],
      [
        String.raw`ENOENT: no such file or directory, open C:\Users\Jane Doe\proj\.env.local`,
        `ENOENT: no such file or directory, open ${M}`,
      ],
      [String.raw`<C:\Users\jane\x>`, `<${M}>`],
      [String.raw`app-C:\Users\jane\x`, `app-${M}`],
      [String.raw`see.C:\Other Folder\y z\file.ts:12:5 failed`, `see.${M}:12:5 failed`],
      [String.raw`at \\fileserver\Share Name\team\a.txt`, `at ${M}`],
      ['file:///C:/Users/Jane%20Doe/a.html', M],
      ['file:///srv/private folder/x.js', M],
      [String.raw`root D:/Work Spaces/Client App/src`, `root ${M}`],
      [String.raw`xD:\Work Spaces\Client App`, `x${M}`],
      ['/home/jane doe', M],
      ['/etc/passwd', M],
      ['cat /tmp/verdict build/out.log', `cat ${M}`],
    ];
    for (const [input, expected] of cases) {
      expect(mask(input), input).toBe(expected);
    }
  });

  it('keeps app routes and URL paths readable', () => {
    const kept = [
      'Navigating to /settings/billing returns 500',
      'GET /api/orders failed',
      'ws://host/x closed',
      'wss://example.test/home/feed',
      'https://example.test/var/items?page=2',
      'goto("/users/42")',
    ];
    for (const text of kept) {
      expect(mask(text), text).toBe(text);
    }
  });

  it('strips userinfo and local paths from URLs', () => {
    expect(mask('http://user:pw@localhost:3000/@fs/srv/app/vite.ts')).toBe(
      `http://localhost:3000/${M}`,
    );
    expect(mask('https://example.test/?source=%2Fprivate%2Fconfig.txt')).toBe(
      `https://example.test/?source=${M}`,
    );
  });

  it('ignores filesystem roots and one-segment POSIX roots as literal roots', () => {
    const plain = createPathMasker(['/', 'C:\\', '/app']);
    expect(plain('GET /app/settings')).toBe('GET /app/settings');
  });
});
