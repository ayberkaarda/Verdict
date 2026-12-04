import { describe, expect, it } from 'vitest';
import {
  StreamingJsonParser,
  type StreamingJsonError,
} from '../../src/ai/streaming-json-parser.js';

describe('StreamingJsonParser', () => {
  it('emits the same values at every byte split', () => {
    const document = ` \n{ "specs": [${String.raw`{"title":"escaped \"quote\", \\ and \u007b [}]"}`},
      {"title":"Türkiye 🙂","nested":[{"value":true},null]}, -1.5e2, "last"] } \t`;
    const source = Buffer.from(document);
    const expected = [
      { title: 'escaped "quote", \\ and { [}]' },
      { title: 'Türkiye 🙂', nested: [{ value: true }, null] },
      -150,
      'last',
    ];
    for (let split = 0; split <= source.length; split += 1) {
      const decoder = new TextDecoder();
      const parser = new StreamingJsonParser();
      const first = parser.push(decoder.decode(source.subarray(0, split), { stream: true }));
      const second = parser.push(decoder.decode(source.subarray(split)));
      expect([...first, ...second], `split at byte ${String(split)}`).toEqual(expected);
      expect(parser.end()).toBe(true);
    }
  });

  it('emits a closed object immediately and handles a split Unicode escape in the key', () => {
    const parser = new StreamingJsonParser({ key: 'items' });
    expect(parser.push(String.raw`{"it\u00`)).toEqual([]);
    expect(parser.push('65ms": [{"first":true}')).toEqual([{ first: true }]);
    expect(parser.push(', ["next"]]}')).toEqual([['next']]);
    expect(parser.end()).toBe(true);
  });

  it('reports an oversized element once and resumes with the next element', () => {
    const events: StreamingJsonError[] = [];
    const parser = new StreamingJsonParser({ onError: (event) => events.push(event) });
    const huge = 'a'.repeat(64 * 1024);
    expect(parser.push(`{"specs":[{}, {"text":"${huge}`)).toEqual([{}]);
    expect(events).toEqual([{ kind: 'element_too_large', elementIndex: 1 }]);
    expect(parser.push(' } ] \\" still inside", "nested":[{}]}, {"ok":true}]}')).toEqual([
      { ok: true },
    ]);
    expect(events).toHaveLength(1);
    expect(parser.end()).toBe(true);
  });

  it('counts UTF-8 bytes across a split surrogate pair and accepts the exact limit', () => {
    const events: StreamingJsonError[] = [];
    const parser = new StreamingJsonParser({
      maxElementBytes: 6,
      onError: (event) => events.push(event),
    });
    expect(parser.push('{"specs":["\ud83d')).toEqual([]);
    expect(parser.push('\ude42", "\ud83d')).toEqual(['🙂']);
    expect(parser.push('\ude42a", null]}')).toEqual([null]);
    expect(events).toEqual([{ kind: 'element_too_large', elementIndex: 1 }]);
    expect(parser.end()).toBe(true);
  });

  it('discards an incomplete tail while retaining the already emitted values', () => {
    const parser = new StreamingJsonParser();
    expect(parser.push('{"specs":[{"kept":true}, {"unfinished":"')).toEqual([{ kept: true }]);
    expect(parser.end()).toBe(false);
    expect(parser.push('rest"}]}')).toEqual([]);
    expect(parser.end()).toBe(false);
  });

  it('reports a malformed element and preserves later complete values', () => {
    const events: StreamingJsonError[] = [];
    const parser = new StreamingJsonParser({ onError: (event) => events.push(event) });
    expect(parser.push('{"specs":[{"bad":}, true]}')).toEqual([true]);
    expect(events).toEqual([{ kind: 'invalid_element', elementIndex: 0 }]);
    expect(parser.end()).toBe(false);
  });

  it.each(['{"other":[]}', '{"specs":[]', '{"specs":[{},]}', '{"specs":[]}x'])(
    'rejects invalid or incomplete framing in %s',
    (document) => {
      const parser = new StreamingJsonParser();
      parser.push(document);
      expect(parser.end()).toBe(false);
    },
  );

  it('accepts an empty array', () => {
    const parser = new StreamingJsonParser();
    expect(parser.push('{"specs":[]}')).toEqual([]);
    expect(parser.end()).toBe(true);
  });
});
