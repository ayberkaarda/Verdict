// Regression tests for scanner evasions found by black-box attack runs: a file name that opts
// code out of the rules, aliased or indirect forms of child_process and eval, and private keys in
// files the walk did not consider.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { runSast } from '../../src/scanner/sast/index.js';
import { scanBatch } from '../../src/scanner/sast/scan-file.js';

const EXEC = 'exec.child-process-non-literal';
const EVAL = 'code.eval-non-literal';

function rulesIn(content: string): string[][] {
  const result = scanBatch([{ kind: 'code', path: 'src/a.js', test: false, content }]);
  return result.candidates.map(({ ruleId, locations }) => [
    ruleId,
    locations.map(({ line }) => String(line)).join(','),
  ]);
}

describe('aliased and indirect child_process and eval calls', () => {
  it('follows a child_process method copied into a local binding', () => {
    expect(
      rulesIn(
        [
          "const cp = require('child_process');",
          'const run = cp.exec;',
          'const { execSync: sync } = cp;',
          'export const a = (cmd) => run(cmd);',
          'export const b = (cmd) => sync(cmd);',
        ].join('\n'),
      ),
    ).toEqual([[EXEC, '4,5']]);
  });

  it('flags dynamic imports and module.require of child_process', () => {
    expect(
      rulesIn(
        [
          'export async function a(cmd) {',
          "  const cp = await import('node:child_process');",
          '  cp.exec(cmd);',
          "  const { execSync } = await import('child_process');",
          '  execSync(cmd);',
          '}',
          "export const b = (cmd) => module.require('child_process').exec(cmd);",
          "export const c = (cmd) => process.mainModule.require('child_process').exec(cmd);",
        ].join('\n'),
      ),
    ).toEqual([[EXEC, '3,5,7,8']]);
  });

  it('flags a dynamically chosen child_process method with a dynamic argument', () => {
    expect(
      rulesIn(
        [
          "const cp = require('child_process');",
          "export const a = (cmd) => cp['exe' + 'c'](cmd);",
          "export const b = (name) => cp[name]('ls');",
        ].join('\n'),
      ),
    ).toEqual([[EXEC, '2']]);
  });

  it('flags indirect and global eval', () => {
    expect(
      rulesIn(
        [
          'export const a = (code) => (0, eval)(code);',
          'export const b = (code) => globalThis.eval(code);',
          "export const c = (code) => window['eval'](code);",
          'export const d = (code) => new globalThis.Function(code);',
          "export const e = () => globalThis.eval('1 + 1');",
          'export const f = (code, x) => x.eval(code);',
        ].join('\n'),
      ),
    ).toEqual([[EVAL, '1,2,3,4']]);
  });
});

describe('workspace walk', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'verdict-attack-sast-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function put(relative: string, content: string): Promise<void> {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  async function scan() {
    const registered: string[] = [];
    const result = await runSast({
      paths: await PathPolicy.create(root),
      signal: new AbortController().signal,
      registerSecrets: (values) => registered.push(...values),
    });
    return { result, registered };
  }

  it('scans hand-written code in a .min.js file and only secrets of a minified one', async () => {
    const vulnerable =
      "const cp = require('child_process');\nmodule.exports = (req) => cp.exec('ls ' + req.query.d);\n";
    const minified = `!function(){var e=0;${'e+=1;'.repeat(400)}Function(window.x)}();\n`;
    await put('src/index.js', 'export const ok = 1;\n');
    await put('src/app.min.js', vulnerable);
    await put('public/vendor.min.js', minified);
    const { result } = await scan();
    expect(result.status).toBe('completed');
    expect(result.candidates.map(({ ruleId, target }) => [ruleId, target])).toEqual([
      [EXEC, 'src/app.min.js'],
    ]);
  });

  it('finds private keys in extension-less SSH key files and encrypted PEM blocks', async () => {
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz';
    await put('src/index.js', 'export const ok = 1;\n');
    await put(
      'deploy/id_ed25519',
      `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`,
    );
    await put(
      'certs/server.pem',
      `-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFHzBJBgkqhkiG9w0BBQ0w${body}\n-----END ENCRYPTED PRIVATE KEY-----\n`,
    );
    const { result, registered } = await scan();
    expect(result.candidates.map(({ ruleId, target }) => [ruleId, target]).sort()).toEqual([
      ['secrets.private-key', 'certs/server.pem'],
      ['secrets.private-key', 'deploy/id_ed25519'],
    ]);
    expect(registered).toHaveLength(2);
  });
});
