import { describe, expect, it } from 'vitest';
import { scanBatch } from '../../../src/scanner/sast/scan-file.js';
import { assertCandidateVariant, type ScanCandidate } from '../../../src/scanner/types.js';

// Provider-shaped values are assembled at run time from obviously fake parts, so no literal in
// the repository looks like a live credential to a push-protection scanner.
const fake = (...parts: string[]): string => parts.join('');
const TOKENS = {
  aws: fake('AKIA', 'FAKEFIXTURE00000'),
  github: fake('ghp', '_', 'fakeFixtureToken'.padEnd(36, '0')),
  openai: fake('sk-', 'proj-fake-fixture-token-0001'),
  anthropic: fake('sk-', 'ant-fake-fixture-token-0001'),
  slack: fake('xox', 'b-0000-fake-fixture'),
  stripe: fake('sk_', 'live_', 'fakeFixture00000'),
  google: fake('AIza', 'FakeFixtureKey'.padEnd(35, '0')),
} as const;

function scanCode(content: string, path = 'src/sample.tsx'): ScanCandidate[] {
  return scanBatch([{ kind: 'code', path, test: false, content }]).candidates;
}

function summary(candidates: readonly ScanCandidate[]): string[] {
  return candidates.map(
    ({ ruleId, locations }) => `${ruleId}@${locations.map(({ line }) => line).join(',')}`,
  );
}

/** Every human-readable or verifier-visible field of a candidate. */
function visibleText(candidate: ScanCandidate): string {
  return JSON.stringify([
    candidate.title,
    candidate.hypothesis,
    candidate.recommendation,
    candidate.target,
    candidate.observations,
    candidate.secret ?? null,
  ]);
}

describe('SAST secret rules', () => {
  it('detects every provider token format and names the provider', () => {
    const entries = Object.entries(TOKENS);
    const result = scanBatch([
      {
        kind: 'code',
        path: 'src/providers.ts',
        test: false,
        content: entries.map(([name, value]) => `const ${name}Value = '${value}';`).join('\n'),
      },
    ]);
    expect(result.candidates).toHaveLength(1);
    const [candidate] = result.candidates;
    expect(candidate).toMatchObject({
      kind: 'secret',
      ruleId: 'secrets.provider-token',
      severity: 'critical',
      verification: 'deterministic',
    });
    expect(candidate?.locations.map(({ line }) => line)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(candidate?.observations.map(({ text }) => text)).toEqual([
      'AWS access key (20 chars) on line 1',
      'GitHub token (40 chars) on line 2',
      'OpenAI token (31 chars) on line 3',
      'Anthropic token (30 chars) on line 4',
      'Slack token (22 chars) on line 5',
      'Stripe token (24 chars) on line 6',
      'Google API key (39 chars) on line 7',
    ]);
    expect([...result.secretValues].sort()).toEqual(Object.values(TOKENS).sort());
  });

  it('never puts a matched secret into any candidate text', () => {
    const credential = 'Vx9#Lm2@Qr7!Tz4$Kw';
    const pem = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'not-a-key.fixture-only.not-a-key',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');
    const result = scanBatch([
      {
        kind: 'code',
        path: 'src/all.ts',
        test: false,
        content: [
          ...Object.values(TOKENS).map(
            (value, index) => `export const t${String(index)} = '${value}';`,
          ),
          `export const settings = { clientSecret: '${credential}' };`,
          `export const keyText = \`${pem}\`;`,
        ].join('\n'),
      },
      {
        kind: 'config',
        path: 'deploy/values.yaml',
        test: false,
        content: `apiToken: ${credential}\nservice_key: ${TOKENS.stripe}`,
      },
    ]);
    expect(result.candidates.map(({ ruleId, target }) => `${ruleId} ${target}`)).toEqual([
      'secrets.provider-token src/all.ts',
      'secrets.high-entropy-literal src/all.ts',
      'secrets.private-key src/all.ts',
      'secrets.high-entropy-literal deploy/values.yaml',
      'secrets.provider-token deploy/values.yaml',
    ]);
    expect(result.secretValues).toEqual(
      expect.arrayContaining([...Object.values(TOKENS), credential, pem]),
    );
    for (const candidate of result.candidates) {
      expect(() => {
        assertCandidateVariant(candidate);
      }).not.toThrow();
      const text = visibleText(candidate);
      for (const value of result.secretValues) {
        expect(text).not.toContain(value);
        // No fragment of a value either (the PEM body, a token's tail).
        for (const line of value.split('\n')) expect(text).not.toContain(line.slice(-12));
      }
    }
  });

  it('ignores documentation examples, placeholders and non-credential identifiers', () => {
    const candidates = scanCode(
      [
        `const sample = '${fake('AKIA', 'IOSFODNN7EXAMPLE')}';`,
        `const docs = '${fake('ghp', '_', 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')}';`,
        "const password = '<your-password-here>';",
        "const apiKey = 'your-api-key-goes-here';",
        "const token = '${SERVICE_TOKEN_VALUE}';",
        "const secret = 'abcdefghijklmnopqrstuvwxyz';",
        "const clientSecret = process.env.CLIENT_SECRET ?? '';",
        "const description = 'Kp7!Rw2@Mx9#Lq4$Zn';",
        "const passwordHint = 'short';",
        '// -----BEGIN PUBLIC KEY-----',
      ].join('\n'),
      'src/lookalikes.ts',
    );
    expect(candidates).toEqual([]);
  });
});

describe('SAST code rule look-alikes', () => {
  it('flags dynamic evaluation only for the global eval and Function', () => {
    const candidates = scanCode(
      [
        'export function run(input: string, sandbox: { eval(v: string): void }) {',
        '  const eval2 = (value: string) => value;',
        '  sandbox.eval(input);',
        '  eval2(input);',
        '  eval(`1 + 1`);',
        '  new Function(input);',
        '  setTimeout(input);',
        '}',
        'function shadow(Function: (v: string) => void, input: string) { Function(input); }',
      ].join('\n'),
    );
    expect(summary(candidates)).toEqual(['code.eval-non-literal@6']);
  });

  it('flags SQL built from data but not bound or non-SQL strings', () => {
    const candidates = scanCode(
      [
        'export async function q(db, id, table) {',
        "  await db.query('SELECT a FROM t WHERE id = $1', [id]);",
        "  await db.query('SELECT a FROM t WHERE id = :id', { id });",
        '  await db.query(`Selected ${id} items from the list`);',
        "  await log.raw('update ' + id);",
        '  await prisma.$queryRawUnsafe(`DELETE FROM ${table} WHERE id = 1`);',
        "  await knex.raw('UPDATE t SET a = ' + id + ' WHERE b = 1');",
        '}',
      ].join('\n'),
    );
    expect(summary(candidates)).toEqual(['sql.string-concat@6,7']);
  });

  it('flags child processes only from child_process with dynamic commands', () => {
    const candidates = scanCode(
      [
        "import { exec, execFile, spawn } from 'node:child_process';",
        "import { exec as run } from './runner';",
        'export function go(cmd: string, arg: string) {',
        '  run(cmd);',
        "  exec('git status');",
        "  execFile('git', [arg]);",
        "  spawn('git', ['log', arg], { shell: true });",
        '  /x/.exec(cmd);',
        '  execFile(cmd);',
        '}',
      ].join('\n'),
    );
    expect(candidates.map(({ ruleId, severity }) => `${ruleId} ${severity}`)).toEqual([
      'exec.child-process-non-literal high',
    ]);
    expect(candidates[0]?.locations.map(({ line }) => line)).toEqual([7, 9]);
  });

  it('flags raw HTML only when it is dynamic and unsanitized', () => {
    const candidates = scanCode(
      [
        "import sanitizeHtml from 'sanitize-html';",
        'export const A = ({ html }) => <div dangerouslySetInnerHTML={{ __html: sanitizeHtml(html) }} />;',
        'export const B = ({ html }) => <div dangerouslySetInnerHTML={{ __html: `<b>static</b>` }} />;',
        'export const C = ({ html }) => <div dangerouslySetInnerHTML={{ __html: `<b>${html}</b>` }} />;',
        "export const D = ({ html }) => React.createElement('div', { dangerouslySetInnerHTML: { __html: html } });",
        'export const E = ({ html }) => <div title={html} />;',
      ].join('\n'),
    );
    expect(summary(candidates)).toEqual(['xss.dangerously-set-inner-html@4,5']);
  });

  it('flags CORS wildcard only together with credentials', () => {
    const candidates = scanCode(
      [
        "import cors from 'cors';",
        "app.use(cors({ origin: '*' }));",
        "app.use(cors({ origin: ['https://a.test'], credentials: true }));",
        "app.use(cors({ origin: '*', credentials: 'true' }));",
        "export function h(res) { res.setHeader('Access-Control-Allow-Origin', 'https://a.test'); res.setHeader('Access-Control-Allow-Credentials', 'true'); }",
        "app.use(cors({ origin: '*', credentials: true }));",
      ].join('\n'),
      'src/server.js',
    );
    expect(summary(candidates)).toEqual(['cors.wildcard-with-credentials@6']);
    expect(candidates[0]).toMatchObject({
      kind: 'sast',
      confidence: 0.9,
      verification: 'deterministic',
    });
  });

  it('keeps code findings below the verification threshold unverified', () => {
    const [candidate] = scanCode('export const f = (x) => eval(x);');
    expect(candidate).toMatchObject({
      kind: 'sast',
      confidence: 0.7,
      verification: 'unverified',
      observations: [
        {
          text: 'Dynamic JavaScript evaluation on line 1',
          evidenceIds: ['source:src/sample.tsx:1'],
        },
      ],
    });
    expect(candidate?.secret).toBeUndefined();
  });
});
