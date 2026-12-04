import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { realpathNative } from '../../src/policy/index.js';
import {
  argumentsPointInside,
  buildLaunchEnv,
  commandLineInside,
  detectPorts,
  LineRingBuffer,
  MAX_LINE_LENGTH,
  parseProcNetTcp,
  parseProcStat,
} from '../../src/process/index.js';
import { createRedactor } from '../../src/security/index.js';

const GITHUB_TOKEN = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
const PRIVATE_KEY = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MaGBir/JXHFOqX4h',
  'Q9JjD1TzKOCB8cXgF0AJ5r0Eyq3uZ4GyU6l1FmAjIq3JZcQdN8Lw2mUBlM2QnKx7',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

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

  it('redacts a secret that crosses the line-length boundary before splitting', () => {
    const buffer = new LineRingBuffer(createRedactor({}));
    buffer.write('stdout', `${'x'.repeat(MAX_LINE_LENGTH - 7)} ${GITHUB_TOKEN.slice(0, 20)}`);
    buffer.write('stdout', `${GITHUB_TOKEN.slice(20)} tail\n`);
    buffer.flush();
    const text = buffer.lines().map((entry) => entry.line).join('');
    expect(text).not.toContain(GITHUB_TOKEN.slice(4, 14));
    expect(text).not.toContain(GITHUB_TOKEN.slice(-10));
    expect(text).toContain('[REDACTED:github]');
    expect(buffer.lines().every((entry) => entry.line.length <= MAX_LINE_LENGTH)).toBe(true);
  });

  it('redacts a multiline private key, per stream, even with a line redactor only', () => {
    for (const buffer of [new LineRingBuffer(createRedactor({})), new LineRingBuffer((line) => line)]) {
      const half = Math.floor(PRIVATE_KEY.length / 2);
      buffer.write('stderr', `key:\n${PRIVATE_KEY.slice(0, half)}`);
      buffer.write('stdout', 'stdout is a separate stream\n');
      buffer.write('stderr', `${PRIVATE_KEY.slice(half)}\ndone\n`);
      buffer.flush();
      const lines = buffer.lines();
      const stderr = lines.filter((entry) => entry.stream === 'stderr').map((entry) => entry.line);
      expect(stderr.join('\n')).not.toContain('MIIEpAIBAAKCAQEA');
      expect(stderr.join('\n')).not.toContain('Q9JjD1TzKOCB8cXg');
      expect(stderr).toContain('done');
      expect(lines.find((entry) => entry.stream === 'stdout')?.line).toBe('stdout is a separate stream');
    }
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
    expect(commandLineInside('/home/dev/shop', 'node /tmp/home/dev/shop/server.js', 'linux')).toBe(false);
    expect(
      commandLineInside('C:\\dev\\Shop', '"C:\\node.exe" c:/dev/shop/node_modules/x.js', 'win32'),
    ).toBe(true);
  });
});

describe('argumentsPointInside', () => {
  it('identifies by the canonical executable or script argument only, on argument boundaries', async () => {
    const base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-args-')));
    const root = path.join(base, 'shop');
    try {
      await mkdir(path.join(root, 'node_modules', 'vite', 'bin'), { recursive: true });
      await writeFile(path.join(root, 'server.js'), '');
      await writeFile(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '');
      await mkdir(path.join(base, 'elsewhere'), { recursive: true });
      await writeFile(path.join(base, 'elsewhere', 'server.js'), '');
      const node = process.execPath;
      const inside = (argv: string[]): Promise<boolean> => argumentsPointInside(root, argv);

      expect(await inside([node, path.join(root, 'server.js')])).toBe(true);
      expect(await inside([node, '--enable-source-maps', path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', '5173'])).toBe(true);
      expect(await inside([node, '-r', path.join(root, 'server.js'), path.join(base, 'elsewhere', 'server.js')])).toBe(false);
      // The workspace path only as some other argument is not evidence.
      expect(await inside([node, path.join(base, 'elsewhere', 'server.js'), root])).toBe(false);
      expect(await inside([node, path.join(base, 'elsewhere', 'server.js'), `--root=${root}`])).toBe(false);
      // A path that merely contains the workspace path after an unrelated prefix.
      expect(await inside([node, path.join(base, 'elsewhere', root.replace(/^[A-Za-z]:/, ''), 'server.js')])).toBe(false);
      // Relative scripts cannot be placed without the process's working directory.
      expect(await inside([node, 'server.js'])).toBe(false);
      expect(await inside([node, '-e', 'require("x")'])).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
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
    expect(parseProcNetTcp(text)).toEqual([
      { port: 8080, inode: '55555', address: '127.0.0.1', family: 4 },
    ]);
  });
});
