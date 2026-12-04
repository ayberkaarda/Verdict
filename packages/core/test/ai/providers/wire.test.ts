import { describe, expect, it } from 'vitest';
import { decodeNdjson, decodeSse, type SseEvent } from '../../../src/ai/providers/wire.js';
import { fixture } from './mock-server.js';

function chunked(bytes: Buffer, ...cuts: number[]): AsyncIterable<Buffer> {
  const parts: Buffer[] = [];
  let start = 0;
  for (const cut of cuts) {
    parts.push(bytes.subarray(start, cut));
    start = cut;
  }
  parts.push(bytes.subarray(start));
  return (async function* () {
    for (const part of parts) yield await Promise.resolve(part);
  })();
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

describe('wire decoders', () => {
  it('decodes the same SSE events wherever the stream is split', async () => {
    const bytes = Buffer.from(fixture('anthropic/messages-tool.sse'), 'utf8');
    const expected = await collect(decodeSse(chunked(bytes)));
    expect(expected.map((e) => e.event)).toContain('message_delta');
    for (let cut = 1; cut < bytes.length; cut += 7) {
      const events: SseEvent[] = await collect(decodeSse(chunked(bytes, cut)));
      expect(events).toEqual(expected);
    }
  });

  it('keeps multi-byte characters split across chunks', async () => {
    const bytes = Buffer.from('data: {"t":"çğü✓"}\r\n\r\n', 'utf8');
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const [event] = await collect(decodeSse(chunked(bytes, cut)));
      expect(event).toEqual({ event: 'message', data: '{"t":"çğü✓"}' });
    }
  });

  it('joins multi-line data, skips comments and flushes a final event without a blank line', async () => {
    const bytes = Buffer.from(': keep-alive\nevent: x\ndata: a\ndata: b\n\ndata: tail', 'utf8');
    expect(await collect(decodeSse(chunked(bytes)))).toEqual([
      { event: 'x', data: 'a\nb' },
      { event: 'message', data: 'tail' },
    ]);
  });

  it('decodes NDJSON lines split anywhere', async () => {
    const bytes = Buffer.from(fixture('ollama/chat.ndjson'), 'utf8');
    const expected = await collect(decodeNdjson(chunked(bytes)));
    expect(expected).toHaveLength(8);
    for (let cut = 1; cut < bytes.length; cut += 11) {
      expect(await collect(decodeNdjson(chunked(bytes, cut)))).toEqual(expected);
    }
  });
});
