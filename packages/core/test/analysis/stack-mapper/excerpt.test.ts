import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSourceExcerpt } from '../../../src/analysis/stack/excerpt.js';
import { createRedactor } from '../../../src/security/redactor.js';
import { createWorkspace, type TempWorkspace } from './helpers.js';

// Source excerpts are redacted with the whole file in view: a window that starts inside a
// multiline private key must not expose the key body it cut from its opening marker.

let workspace: TempWorkspace;
const redactor = createRedactor({});
const redact = (text: string): string => redactor.redact(text);

const KEY_BODY = Array.from(
  { length: 40 },
  (_, index) => `QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo${String(index).padStart(2, '0')}x`,
);

function sourceWithKey(): string {
  const lines: string[] = [];
  for (let index = 1; index <= 10; index++) lines.push(`// filler ${String(index)}`);
  lines.push('const key = `-----BEGIN RSA PRIVATE KEY-----');
  lines.push(...KEY_BODY);
  lines.push('-----END RSA PRIVATE KEY-----`;');
  while (lines.length < 140)
    lines.push(`export const value${String(lines.length + 1)} = ${String(lines.length + 1)};`);
  return lines.join('\n');
}

beforeAll(async () => {
  workspace = await createWorkspace();
});

afterAll(() => {
  workspace.cleanup();
});

describe('readSourceExcerpt', () => {
  it('masks a private key whose opening marker lies before the window', async () => {
    const content = sourceWithKey();
    workspace.write('src/key.ts', content);
    // Lines 11..52 hold the key; the window 40..120 starts inside the key body.
    const excerpt = await readSourceExcerpt(workspace.policy, 'src/key.ts', 80, redact);
    expect(excerpt).not.toBeNull();
    expect(excerpt).toMatchObject({ startLine: 40, endLine: 120, focusLine: 80 });
    const lines = excerpt?.text.split('\n') ?? [];
    expect(lines).toHaveLength(81);
    for (const body of KEY_BODY) expect(excerpt?.text).not.toContain(body);
    expect(excerpt?.text).not.toContain('END RSA PRIVATE KEY');
    // Line numbers are preserved: the focus line and the line after the key keep their text.
    const original = content.split('\n');
    expect(lines[80 - 40]).toBe(original[80 - 1]);
    expect(lines[53 - 40]).toBe(original[53 - 1]);
    expect(lines[52 - 40]).toBe('');
  });

  it('shows a multiline mask on its first line', async () => {
    const content = sourceWithKey();
    workspace.write('src/key3.ts', content);
    const excerpt = await readSourceExcerpt(workspace.policy, 'src/key3.ts', 11, redact, 1);
    expect(excerpt?.text).toBe('// filler 10\nconst key = `[REDACTED:pem]`;\n');
  });

  it('keeps every line intact when nothing spans lines', async () => {
    const content = Array.from({ length: 50 }, (_, index) => `line ${String(index + 1)}`).join(
      '\n',
    );
    workspace.write('src/plain.ts', content);
    const excerpt = await readSourceExcerpt(workspace.policy, 'src/plain.ts', 10, redact, 3);
    expect(excerpt?.text).toBe('line 7\nline 8\nline 9\nline 10\nline 11\nline 12\nline 13');
  });

  it('keeps line numbers after a key that closes before the window', async () => {
    const content = sourceWithKey();
    workspace.write('src/key2.ts', content);
    const excerpt = await readSourceExcerpt(workspace.policy, 'src/key2.ts', 100, redact, 5);
    const original = content.split('\n');
    expect(excerpt?.text).toBe(original.slice(94, 105).join('\n'));
  });
});
