// Regression tests for the verifier context found by black-box attack runs: Unicode line
// separators that shift the excerpt away from the flagged call, and credential literals the run
// redactor does not know reaching the provider.
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { scanBatch } from '../../src/scanner/sast/scan-file.js';
import type { PlainScanCandidate } from '../../src/scanner/types.js';
import { buildVerifyContext } from '../../src/scanner/verify/index.js';
import { createRedactor } from '../../src/security/redactor.js';

/** U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR: line terminators for the parser. */
const LS = String.fromCodePoint(0x2028);
const PS = String.fromCodePoint(0x2029);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'verdict-attack-verify-'));
  await mkdir(join(root, 'src'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function contextFor(content: string): Promise<{ text: string; line: number }> {
  await writeFile(join(root, 'src', 'a.js'), content);
  const [candidate] = scanBatch([
    { kind: 'code', path: 'src/a.js', test: false, content },
  ]).candidates;
  if (candidate?.kind !== 'sast') throw new Error('no candidate');
  const paths = await PathPolicy.create(root);
  const result = await buildVerifyContext(
    paths,
    createRedactor({}),
    candidate satisfies PlainScanCandidate,
  );
  return { text: result.text, line: candidate.locations[0]?.line ?? 0 };
}

describe('verifier context', () => {
  it('shows the flagged call when the file uses U+2028/U+2029 line separators', async () => {
    let content = `const cp = require('child_process');${LS.repeat(60)}${PS.repeat(
      60,
    )}module.exports = (r) => cp.exec(r.query.cmd);\n`;
    for (let index = 0; index < 150; index += 1) {
      content += `// padding ${String(index)}: the command is validated above\n`;
    }
    const { text, line } = await contextFor(content);
    expect(line).toBe(121);
    expect(text).toContain(`${String(line)}| module.exports = (r) =&gt; cp.exec(r.query.cmd);`);
  });

  it('masks credential literals the run redactor does not know', async () => {
    const content = [
      "const cp = require('child_process');",
      'const cfg = { password: \'S3cret!Pass\', apiToken: "tok-12345" };',
      'const dbPassword = "hunter2";',
      'config.clientSecret = `abc-def`;',
      "const label = 'password: shown';",
      'module.exports = (r) => cp.exec(r.query.cmd);',
    ].join('\n');
    const { text } = await contextFor(content);
    for (const value of ['S3cret!Pass', 'tok-12345', 'hunter2', 'abc-def']) {
      expect(text).not.toContain(value);
    }
    expect(text).toContain("const label = 'password: shown';");
    expect(text).toContain('cp.exec(r.query.cmd)');
  });
});
