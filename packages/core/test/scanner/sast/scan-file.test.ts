import { describe, expect, it } from 'vitest';
import { MAX_SAST_SECRETS, MAX_SECRET_LENGTH } from '../../../src/scanner/limits.js';
import { scanBatch } from '../../../src/scanner/sast/scan-file.js';
import { MAX_CANDIDATE_OCCURRENCES } from '../../../src/scanner/types.js';

describe('SAST rules', () => {
  it('handles templates, aliases, and shadowed child process functions', () => {
    const result = scanBatch([
      {
        kind: 'code',
        path: 'src/input.ts',
        test: false,
        content: [
          "import * as cp from 'node:child_process';",
          "import { spawnSync as launch } from 'child_process';",
          "const { exec: run } = require('node:child_process');",
          'export function sample(input: string) {',
          '  Function(input);',
          "  new Function('argument', input);",
          '  db.execute(`SELECT name FROM items WHERE id = ${input}`);',
          "  db.query('SELECT ' + 'name FROM items');",
          "  launch('git', [input], { shell: true });",
          "  launch('git', [input]);",
          "  cp['execSync'](input);",
          '  run(input);',
          '}',
          'export function ignore(run: (value: string) => void, input: string) { run(input); }',
        ].join('\n'),
      },
    ]);
    expect(
      result.candidates.map(({ ruleId, severity, locations }) => [
        ruleId,
        severity,
        locations.map(({ line }) => line),
      ]),
    ).toEqual([
      ['code.eval-non-literal', 'high', [5, 6]],
      ['sql.string-concat', 'high', [7]],
      ['exec.child-process-non-literal', 'critical', [9, 11, 12]],
    ]);
  });

  it('pairs CORS headers within their owning function', () => {
    const result = scanBatch([
      {
        kind: 'code',
        path: 'headers.js',
        test: false,
        content: [
          "function origin(res) { res.setHeader('Access-Control-Allow-Origin', '*'); }",
          "function credentials(res) { res.set('access-control-allow-credentials', 'true'); }",
          'function both(res) {',
          "  res.header('Access-Control-Allow-Origin', '*');",
          "  res.set('Access-Control-Allow-Credentials', 'true');",
          '}',
          'function separate(res) {',
          "  res.setHeader('Access-Control-Allow-Origin', '*');",
          "  return () => res.setHeader('Access-Control-Allow-Credentials', 'true');",
          '}',
        ].join('\n'),
      },
    ]);
    expect(result.candidates).toMatchObject([
      {
        ruleId: 'cors.wildcard-with-credentials',
        confidence: 0.85,
        verification: 'deterministic',
        locations: [{ path: 'headers.js', line: 4, column: 3 }],
        observations: [{ evidenceIds: ['source:headers.js:4'] }],
      },
    ]);
  });

  it('caps evidence while retaining every distinct secret, including in test files', () => {
    const tokens = Array.from(
      { length: 10 },
      (_, index) => `sk-fake-fixture-Q8w6E4r2T9y7-${String(index)}`,
    );
    const result = scanBatch([
      {
        kind: 'code',
        path: 'src/sample.test.js',
        test: true,
        content: [
          'const apiKey = "N7z@4wP#2tR$9yC%6qE";',
          'eval(source);',
          ...tokens.map((value) => `const token = '${value}';`),
        ].join('\r\n'),
      },
    ]);
    expect(result.candidates).toMatchObject([
      {
        ruleId: 'secrets.provider-token',
        verification: 'deterministic',
        secret: { identifier: 'token', provider: 'openai' },
      },
    ]);
    const candidate = result.candidates[0];
    expect(candidate?.observations).toHaveLength(MAX_CANDIDATE_OCCURRENCES);
    expect(candidate?.locations).toHaveLength(MAX_CANDIDATE_OCCURRENCES);
    expect(candidate?.locations[0]).toEqual({ path: 'src/sample.test.js', line: 3, column: 16 });
    expect(result.secretValues).toEqual(tokens);
    for (const token of tokens) expect(JSON.stringify(result.candidates)).not.toContain(token);
  });

  it('finds quoted config literals and full PEM blocks without leaking their values', () => {
    const credential = 'S3v!f9T@7dX#2uY$6wJ';
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'invalid.fixture.material',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const result = scanBatch([
      { kind: 'config', path: '.env.example', test: false, content: `API_KEY="${credential}"` },
      { kind: 'key', path: 'test/sample.pem', test: true, content: pem },
    ]);
    expect(result.secretValues).toEqual([credential, pem]);
    expect(result.candidates).toMatchObject([
      {
        ruleId: 'secrets.high-entropy-literal',
        confidence: 0.6,
        secret: { identifier: 'API_KEY' },
      },
      { ruleId: 'secrets.private-key', confidence: 0.95, secret: { provider: null } },
    ]);
    expect(JSON.stringify(result.candidates)).not.toContain(credential);
    expect(JSON.stringify(result.candidates)).not.toContain('invalid.fixture.material');
  });

  it('bounds the distinct literals returned from a batch by count and length', () => {
    const tokens = Array.from({ length: MAX_SAST_SECRETS + 1 }, (_, i) =>
      ['sk', 'fake', 'fixture', 'bounded', 'Q8w6E4r2T9y7', String(i)].join('-'),
    );
    const tooLong = `sk-${'a'.repeat(MAX_SECRET_LENGTH)}`;
    const result = scanBatch([
      {
        kind: 'code',
        path: 'tokens.test.js',
        test: true,
        content: [tooLong, ...tokens].map((value) => `// ${value}`).join('\n'),
      },
    ]);
    expect(result.secretLimitHit).toBe(true);
    expect(result.secretValues).toEqual(tokens.slice(0, MAX_SAST_SECRETS));
  });
});
