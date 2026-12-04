import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { createRedactor, loadDotEnvSecrets } from '../../src/security/index.js';

const jwtHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
const jwtBody = Buffer.from('{"sub":"test-account"}').toString('base64url');
const jwt = `${jwtHeader}.${jwtBody}.demonstration_signature`;
const jweHeader = Buffer.from(' {"alg":"dir","enc":"A256GCM"}').toString('base64url');
const pemStart = '-----BEGIN ENCRYPTED PRIVATE KEY-----\n';
const pemEnd = '-----END ENCRYPTED PRIVATE KEY-----';
const pem = `${pemStart}ZmFrZS1rZXktY29udGVudHM=\r\nbW9yZS1mYWtlLWtleS1jb250ZW50cw==\n${pemEnd}`;
const patterns: [string, string, string][] = [
  ['OpenAI', 'sk-proj-demo_0123456789abcdef', '[REDACTED:openai]'],
  ['Anthropic', 'sk-ant-api03-demo_0123456789abcdef', '[REDACTED:anthropic]'],
  ...['p', 'o', 'u', 's', 'r'].map(
    (prefix): [string, string, string] => [
      `GitHub ${prefix}`,
      `gh${prefix}_0123456789abcdef`,
      '[REDACTED:github]',
    ],
  ),
  ['AWS', 'AKIA1234567890ABCDEF', '[REDACTED:aws]'],
  ...['a', 'b', 'p'].map(
    (prefix): [string, string, string] => [
      `Slack ${prefix}`,
      `xox${prefix}-123456-0123456789abcdef`,
      '[REDACTED:slack]',
    ],
  ),
  ['Google', `AIza${'A7_-Z'.repeat(7)}`, '[REDACTED:google]'],
  ['JWT', jwt, '[REDACTED:jwt]'],
  ['JWE', `${jweHeader}..dummy_iv.dummy_ciphertext.dummy_tag`, '[REDACTED:jwt]'],
  [
    'URI',
    'postgresql://db-user:p%40ss:word@db.example/app',
    'postgresql://[REDACTED:uri]@db.example/app',
  ],
  [
    'URI with an empty username',
    'redis://:p%40ss@cache.example',
    'redis://[REDACTED:uri]@cache.example',
  ],
  ['Bearer', 'aUtHoRiZaTiOn: bearer xyz+/=', 'aUtHoRiZaTiOn: bearer [REDACTED:bearer]'],
  [
    'Quoted Bearer',
    `"Authorization": "Bearer ${jwt}"`,
    '"Authorization": "Bearer [REDACTED:bearer]"',
  ],
  ['api_key', 'API_KEY=alpha-01', 'API_KEY=[REDACTED:key-value]'],
  ['apikey', 'apikey = "two words"', 'apikey = "[REDACTED:key-value]"'],
  ['password', String.raw`"password": "p\"ass\\word"`, '"password": "[REDACTED:key-value]"'],
  ['secret', "SECRET='two words'", "SECRET='[REDACTED:key-value]'"],
  ['token', 'token=YWJjZA==', 'token=[REDACTED:key-value]'],
  ['access_token', '"access_token": "dummy-token"', '"access_token": "[REDACTED:key-value]"'],
  ['PEM', pem, '[REDACTED:pem]'],
];

describe('Redactor', () => {
  const redactor = createRedactor({});

  it.each(patterns)(
    'masks %s and preserves surrounding text at every split',
    (_name, secret, mask) => {
      const input = `left ${secret} right`;
      const expected = `left ${mask} right`;
      expect(redactor.redact(input)).toBe(expected);
      for (let split = 0; split <= input.length; split++) {
        const stream = redactor.stream();
        const head = stream.push(input.slice(0, split));
        const tail = stream.push(input.slice(split));
        expect(head + tail + stream.end()).toBe(expected);
      }
    },
  );

  it('matches dynamic secrets literally, preferring longer matches and covering overlaps', () => {
    const literal = '.+[foo]\\$\nsecret';
    const dynamic = createRedactor({
      dynamicSecrets: ['foo', literal, 's3cr3t', 's3cr3t-+long', 'long!'],
    });
    expect(dynamic.redact(`foo / ${literal} / s3cr3t-+long! / foobar`)).toBe(
      '[REDACTED:dynamic] / [REDACTED:dynamic] / [REDACTED:dynamic] / [REDACTED:dynamic]bar',
    );
    const stream = dynamic.stream();
    expect(stream.push('safe s3cr3t')).toBe('safe ');
    expect(stream.push('-+long!\n')).toBe('[REDACTED:dynamic]\n');
    expect(stream.end()).toBe('');
  });

  it('holds a provider prefix across chunks and emits the safe prefix immediately', () => {
    const stream = redactor.stream();
    expect(stream.push('request okay, sk-')).toBe('request okay, ');
    expect(stream.push('demo_0123456789abcdef\n')).toBe('[REDACTED:openai]\n');
    expect(stream.end()).toBe('');
  });

  it('holds a multiline PEM until its matching footer in seven-byte chunks', () => {
    const stream = redactor.stream();
    expect(stream.push('before\n')).toBe('before\n');
    const block = pem.replace(pemEnd, `-----END PRIVATE KEY-----\n${pemEnd}`);
    for (let offset = 0; offset < block.length; offset += 7) {
      expect(stream.push(block.slice(offset, offset + 7))).toBe(
        offset + 7 < block.length ? '' : '[REDACTED:pem]',
      );
    }
    expect(stream.push('\nafter\n')).toBe('\nafter\n');
    expect(stream.end()).toBe('');
  });

  it('masks an unclosed PEM at its 16 KiB UTF-8 cap and resumes emitting', () => {
    const stream = redactor.stream();
    const cap = 16 * 1024;
    const padding = 'é'.repeat(Math.floor((cap - pemStart.length - 1) / 2));
    const block = pemStart + padding + 'A'.repeat(cap - Buffer.byteLength(pemStart + padding));
    expect(Buffer.byteLength(block)).toBe(cap);
    expect(stream.push(block.slice(0, -1))).toBe('');
    expect(stream.push(block.slice(-1))).toBe('[REDACTED:pem]');
    expect(stream.push('\nsafe\n')).toBe('\nsafe\n');
    expect(stream.end()).toBe('');
    expect(redactor.redact(`${block}\nsafe\n`)).toBe('[REDACTED:pem]\nsafe\n');
  });

  it('masks an unclosed PEM at EOF and keeps independent streams isolated', () => {
    const first = redactor.stream();
    const second = redactor.stream();
    expect(first.push(`start\n${pemStart}secret-body`)).toBe('start\n');
    expect(second.push('ready\n')).toBe('ready\n');
    expect(first.end()).toBe('[REDACTED:pem]');
    expect(first.end()).toBe('');
    expect(second.end()).toBe('');
  });

  it('preserves ordinary text and previously emitted masks', () => {
    const ordinary =
      'password reset; bearer of bad news; renew token; example.com/path\n' +
      'https://example.com:8443/app?user=dev lots_of_words email@example.org\n' +
      '-----BEGIN CERTIFICATE-----\npublic data\n-----END CERTIFICATE-----\n' +
      'sk-short ordinary.English.words tokenized=sample';
    expect(redactor.redact(ordinary)).toBe(ordinary);
    const input = '"password": "[REDACTED:key-value]" / https://[REDACTED:uri]@test.example';
    expect(redactor.redact(input)).toBe(input);
  });

  it('scans adversarial near-matches with near-linear scaling from 256 KiB to 1 MiB', () => {
    const unit =
      `https://${'a'.repeat(256)}:${'x'.repeat(1024)}; ` +
      `ey${'A'.repeat(1022)}.bb! API_KEY${' '.repeat(32)}?\n`;
    const largeSize = 1024 * 1024;
    const largeInput = unit.repeat(Math.ceil(largeSize / unit.length)).slice(0, largeSize);
    const smallInput = largeInput.slice(0, 256 * 1024);
    const dynamic = createRedactor({ dynamicSecrets: [`${'a'.repeat(256)}b`] });
    dynamic.redact(largeInput);

    function bestScanTime(input: string): number {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        const output = dynamic.redact(input);
        const elapsed = performance.now() - start;
        expect(output).toBe(input);
        best = Math.min(best, elapsed);
      }
      return best;
    }

    const smallTime = bestScanTime(smallInput);
    const largeTime = bestScanTime(largeInput);
    expect(largeTime).toBeLessThan(8 * smallTime);
    expect(largeTime).toBeLessThan(2000);
  });
});

describe('loadDotEnvSecrets', () => {
  it('extracts dotenv values of at least eight characters and skips example files', () => {
    expect(
      loadDotEnvSecrets([
        { name: '.env', content: 'SHORT=1234567\nEXACT=12345678\nEMPTY=\n# SKIP=ignore_this' },
        {
          name: 'app/.env.local',
          content: 'export QUOTED="value # inside" # ignored\nRAW=with#comment',
        },
        { name: 'app\\.env.test', content: "MULTILINE='first line\nsecond line'\n" },
        { name: 'sub/.env.example', content: 'SECRET=not_a_loaded_secret' },
        { name: 'env.txt', content: 'SECRET=also_ignored' },
      ]),
    ).toEqual(['12345678', 'value # inside', 'first line\nsecond line']);
  });

  it('includes overwritten values and recognizes whole multiline assignments', () => {
    const content = 'VALUE=first-secret\nVALUE="second secret\nINNER=still part of the value"';
    expect(loadDotEnvSecrets([{ name: '.env', content }])).toEqual([
      'first-secret',
      'second secret\nINNER=still part of the value',
    ]);
  });
});
