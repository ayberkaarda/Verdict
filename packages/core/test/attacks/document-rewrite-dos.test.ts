import { describe, expect, it } from 'vitest';
import {
  hardenDocumentBody,
  INERT_SPECULATION_RULES_TAG,
  withoutSpeculationRules,
} from '../../src/network/document-hardening.js';

// Attack: a probe (or crawl) document of ~1 MiB made of unterminated `<script` start tags. The
// regular-expression rewrite of speculation rules backtracked from every start tag to the end of
// the document: quadratic work, synchronous in the route handler, which froze the engine for
// minutes (PROBING ran 134 s against its 90 s budget, and no cancel could run meanwhile). The
// rewrite must stay linear on any input.

const SIZE = 1024 * 1024;
const UNITS = [
  '<script a',
  '<script "',
  "<script '",
  '<script a="x" ',
  '<a b="',
  '<script/',
  '<!--<script ',
  '<script><!--<script>',
];

describe('speculation-rules rewrite on hostile documents', () => {
  it('handles 1 MiB of unterminated start tags in linear time', () => {
    for (const unit of UNITS) {
      const html = unit.repeat(Math.ceil(SIZE / unit.length));
      const started = performance.now();
      withoutSpeculationRules(html);
      hardenDocumentBody(Buffer.from(html, 'latin1'), 'text/html');
      expect(performance.now() - started, unit).toBeLessThan(2_000);
    }
  }, 60_000);

  it('still rewrites a real rules tag that follows the hostile prefix', () => {
    const html = `${'<p a="b">'.repeat(50_000)}<script type="speculationrules">{}</script>`;
    expect(withoutSpeculationRules(html)).toContain(INERT_SPECULATION_RULES_TAG);
  });
});
