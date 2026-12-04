import { describe, expect, it } from 'vitest';
import { diffStats, parseUnifiedDiff } from '../src/ui/patch-view';

const PATCH = `--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ function f() {
 const a = 1;
-const b = a.x;
+// guard
+const b = a?.x;
 return b;
\\ No newline at end of file
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,1 @@
-x
+y
`;

describe('unified diff view', () => {
  it('splits files and hunks with old and new line numbers', () => {
    const files = parseUnifiedDiff(PATCH);
    expect(files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts']);
    const lines = files[0]?.hunks[0]?.lines ?? [];
    expect(lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ['context', 10, 10],
      ['del', 11, null],
      ['add', null, 11],
      ['add', null, 12],
      ['context', 12, 13],
      ['note', null, null],
    ]);
    expect(diffStats(files)).toEqual({ added: 3, removed: 2 });
  });

  it('ignores text outside hunks and handles CRLF', () => {
    expect(parseUnifiedDiff('just text\r\nmore')).toEqual([]);
    expect(
      parseUnifiedDiff('--- a/x\r\n+++ b/x\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n')[0]?.hunks[0]?.lines,
    ).toHaveLength(2);
  });
});
