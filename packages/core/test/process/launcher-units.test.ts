import { describe, expect, it } from 'vitest';
import {
  buildLaunchEnv,
  commandLineInside,
  detectPorts,
  LineRingBuffer,
  MAX_LINE_LENGTH,
  parseProcNetTcp,
  parseProcStat,
} from '../../src/process/index.js';

describe('LineRingBuffer', () => {
  it('keeps the last 200 redacted lines and joins lines split across chunks', () => {
    const seen: string[] = [];
    const buffer = new LineRingBuffer((line) => line.replaceAll('hunter2', '***'));
    buffer.onLine((entry) => seen.push(entry.line));
    buffer.write('stdout', 'pass=hun');
    buffer.write('stdout', 'ter2\r\nnext');
    expect(seen).toEqual(['pass=***']);
    buffer.flush();
    expect(seen).toEqual(['pass=***', 'next']);

    for (let i = 0; i < 250; i += 1) buffer.write('stderr', `line ${String(i)}\n`);
    const lines = buffer.lines();
    expect(lines).toHaveLength(200);
    expect(lines[0]?.line).toBe('line 50');
    expect(buffer.tail(2, 'stderr').map((entry) => entry.line)).toEqual(['line 248', 'line 249']);
  });

  it('splits a runaway line instead of growing without bound', () => {
    const buffer = new LineRingBuffer((line) => line);
    buffer.write('stdout', 'x'.repeat(MAX_LINE_LENGTH * 2 + 10));
    expect(buffer.lines().map((entry) => entry.line.length)).toEqual([MAX_LINE_LENGTH, MAX_LINE_LENGTH]);
  });
});

describe('detectPorts', () => {
  it('finds ports in common dev-server banners', () => {
    expect(detectPorts('  ➜  Local:   http://localhost:5173/')).toEqual([5173]);
    expect(detectPorts('\u001b[32m- Local:\u001b[39m http://127.0.0.1:3000')).toEqual([3000]);
    expect(detectPorts('Server listening on port 4000')).toEqual([4000]);
    expect(detectPorts('listening on http://0.0.0.0:8080')).toEqual([8080]);
    expect(detectPorts('Listening at [::]:9000')).toEqual([9000]);
    expect(detectPorts('compiled in 1234 ms')).toEqual([]);
  });
});

describe('buildLaunchEnv', () => {
  it('sets BROWSER and FORCE_COLOR and appends --enable-source-maps once', () => {
    const env = buildLaunchEnv(
      { NODE_OPTIONS: '--max-old-space-size=4096', BROWSER: 'firefox', FORCE_COLOR: '3', KEEP: '1' },
      'linux',
    );
    expect(env).toEqual({
      KEEP: '1',
      BROWSER: 'none',
      FORCE_COLOR: '0',
      NODE_OPTIONS: '--max-old-space-size=4096 --enable-source-maps',
    });
    expect(buildLaunchEnv({ NODE_OPTIONS: '--enable-source-maps' }, 'linux')['NODE_OPTIONS']).toBe(
      '--enable-source-maps',
    );
    const windows = buildLaunchEnv({ node_options: '--trace-warnings', Browser: 'x' }, 'win32');
    expect(windows).toEqual({
      BROWSER: 'none',
      FORCE_COLOR: '0',
      NODE_OPTIONS: '--trace-warnings --enable-source-maps',
    });
  });
});

describe('commandLineInside', () => {
  it('matches a path inside the project and not a sibling with the same prefix', () => {
    expect(commandLineInside('/home/dev/shop', 'node /home/dev/shop/server.js', 'linux')).toBe(true);
    expect(commandLineInside('/home/dev/shop', 'node /home/dev/shop-old/server.js', 'linux')).toBe(false);
    expect(
      commandLineInside('C:\\dev\\Shop', '"C:\\node.exe" c:/dev/shop/node_modules/x.js', 'win32'),
    ).toBe(true);
  });
});

describe('Linux /proc parsing', () => {
  it('parses stat with spaces and parentheses in the command name', () => {
    const stat =
      '1234 (my (odd) proc) S 1000 1234 1234 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0';
    expect(parseProcStat(1234, stat)).toEqual({
      pid: 1234,
      ppid: 1000,
      pgid: 1234,
      startTime: '987654',
    });
  });

  it('treats a zombie as no longer running', () => {
    const stat = '77 (node) Z 1 77 77 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 5555 0 0';
    expect(parseProcStat(77, stat)).toBeNull();
  });

  it('parses listening sockets from /proc/net/tcp', () => {
    const text = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555 1',
      '   1: 0100007F:1F91 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 55556 1',
    ].join('\n');
    expect(parseProcNetTcp(text)).toEqual([{ port: 8080, inode: '55555' }]);
  });
});
