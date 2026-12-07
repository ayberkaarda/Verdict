import { describe, expect, it } from 'vitest';
import {
  documentEncoding,
  hardenDocumentBody,
  INERT_SPECULATION_RULES_TAG,
  withoutSpeculationRules,
} from '../../src/network/document-hardening.js';

// The document rewrite of speculation rules follows the HTML tokenizer and the document's encoding
// (review findings 2 and 5): only real `<script>` start tags change, every other byte is kept.

const RULES = '{"prefetch":[{"source":"list","urls":["http://127.0.0.1:1/x"]}]}';

describe('withoutSpeculationRules (tokenizer)', () => {
  it('rewrites real script start tags, first type attribute wins, references decoded', () => {
    expect(withoutSpeculationRules(`<script type=speculationrules>${RULES}</script>`)).toBe(
      `${INERT_SPECULATION_RULES_TAG}${RULES}</script>`,
    );
    expect(
      withoutSpeculationRules(
        '<SCRIPT data-x=">" type="&#115;peculation&#X72;ules&Tab;">x</SCRIPT>',
      ),
    ).toContain('data-verdict-speculation-rules');
    const plain = '<script type="module" data-type="speculationrules">x</script>';
    expect(withoutSpeculationRules(plain)).toBe(plain);
    const second = '<script type="module" type="speculationrules">x</script>';
    expect(withoutSpeculationRules(second)).toBe(second);
  });

  it('never touches text inside scripts, comments, raw-text elements or templates', () => {
    const inside = [
      `<script>const s = '<script type="speculationrules">${RULES}</scr' + 'ipt>';</script>`,
      `<script><!-- <script type="speculationrules"></script> --></script>`,
      `<!-- <script type="speculationrules">${RULES}</script> -->`,
      `<textarea><script type="speculationrules">${RULES}</script></textarea>`,
      `<style>/* <script type="speculationrules"> */</style>`,
      `<title><script type="speculationrules"></title>`,
      `<template><script type="speculationrules">${RULES}</script></template>`,
      `<plaintext><script type="speculationrules">${RULES}</script>`,
    ];
    for (const html of inside) expect(withoutSpeculationRules(html)).toBe(html);
    // After those elements end, a real tag is found again.
    expect(
      withoutSpeculationRules(
        `<template><b></b></template><script type="speculationrules">${RULES}</script>`,
      ),
    ).toContain(INERT_SPECULATION_RULES_TAG);
  });

  it('decodes out-of-range references without throwing', () => {
    for (const value of ['&#x110000;', '&#99999999999999999999;', '&#0;', '&#xD800;']) {
      const html = `<script type="${value}speculationrules">x</script>`;
      expect(() => withoutSpeculationRules(html)).not.toThrow();
      expect(withoutSpeculationRules(html)).toBe(html);
    }
  });
});

describe('hardenDocumentBody (encodings)', () => {
  const tag = `<script type="speculationrules">${RULES}</script>`;

  it('keeps every other byte of an ASCII-compatible document', () => {
    const body = Buffer.concat([
      Buffer.from([0xe9, 0x80, 0xff]),
      Buffer.from(tag, 'latin1'),
      Buffer.from([0xc3, 0x28]),
    ]);
    const result = hardenDocumentBody(body, 'text/html; charset=windows-1252');
    if (result.kind !== 'rewritten') throw new Error('not rewritten');
    expect(result.body.subarray(0, 3)).toEqual(Buffer.from([0xe9, 0x80, 0xff]));
    expect(result.body.subarray(-2)).toEqual(Buffer.from([0xc3, 0x28]));
    expect(result.contentType).toBeUndefined();
  });

  it('reads UTF-16 documents (BOM or charset) and re-serves them as UTF-8', () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(tag, 'utf16le')]);
    expect(documentEncoding(le, 'text/html')).toBe('utf-16le');
    const fromBom = hardenDocumentBody(le, 'text/html');
    if (fromBom.kind !== 'rewritten') throw new Error('BOM document not rewritten');
    expect(fromBom.body.toString('utf8')).toContain(INERT_SPECULATION_RULES_TAG);
    expect(fromBom.contentType).toBe('text/html; charset=utf-8');

    const be = Buffer.from(tag, 'utf16le').swap16();
    const fromHeader = hardenDocumentBody(be, 'text/html; charset=UTF-16BE');
    expect(fromHeader.kind).toBe('rewritten');
    const noBom = Buffer.from(tag, 'utf16le');
    expect(hardenDocumentBody(noBom, 'text/html; charset=utf-16').kind).toBe('rewritten');
  });

  it('treats a UTF-16 meta declaration as UTF-8, and leaves clean documents alone', () => {
    const meta = Buffer.from(`<meta charset="utf-16">${tag}`, 'utf8');
    expect(documentEncoding(meta, 'text/html')).toBe('utf-8');
    expect(hardenDocumentBody(meta, 'text/html').kind).toBe('rewritten');
    expect(hardenDocumentBody(Buffer.from('<p>ok</p>'), 'text/html')).toEqual({
      kind: 'unchanged',
    });
  });
});
