import { describe, expect, it } from 'vitest';
import { CapabilityTable, knownCapabilities } from '../../../src/ai/capabilities.js';

describe('capability table', () => {
  it('ships known values per server kind', () => {
    expect(knownCapabilities('groq', 'llama-3.3-70b-versatile').streamingStrictSchema).toBe(false);
    expect(knownCapabilities('ollama', 'qwen2.5-coder:7b').keepAlive).toBe(true);
    for (const kind of ['lmstudio', 'llamacpp', 'vllm', 'openai', 'anthropic'] as const) {
      expect(knownCapabilities(kind, 'any-model').keepAlive).toBe(false);
    }
    expect(
      knownCapabilities('lmstudio', 'qwen2.5-coder-7b-instruct').streamingStrictSchema,
    ).toBeNull();
  });

  it('knows which Anthropic models refuse forced tool use and sampling parameters', () => {
    expect(knownCapabilities('anthropic', 'claude-opus-5-5')).toMatchObject({
      forcedToolChoice: false,
      nativeJsonOutput: true,
      temperature: false,
    });
    expect(knownCapabilities('anthropic', 'claude-haiku-4-5')).toMatchObject({
      forcedToolChoice: null,
      temperature: null,
    });
    expect(knownCapabilities('anthropic', 'claude-opus-5').forcedToolChoice).toBeNull();
    expect(knownCapabilities('anthropic', 'claude-opus-5').temperature).toBe(false);
  });

  it('keys learned values by profile and model', () => {
    const table = new CapabilityTable();
    const custom = { id: 'custom-1', kind: 'custom' } as const;
    table.record(custom, 'model-a', { streamingStrictSchema: false });

    expect(table.get(custom, 'model-a').streamingStrictSchema).toBe(false);
    expect(table.get(custom, 'model-b').streamingStrictSchema).toBeNull();
    expect(
      table.get({ id: 'custom-2', kind: 'custom' }, 'model-a').streamingStrictSchema,
    ).toBeNull();
  });

  it('lets learned values override known ones and round-trips them', () => {
    const groq = { id: 'groq', kind: 'groq' } as const;
    const table = new CapabilityTable();
    table.record(groq, 'm', { streamUsageOption: false });
    table.record(groq, 'm', { incrementalStreaming: true });

    const restored = new CapabilityTable(table.entries());
    expect(restored.get(groq, 'm')).toMatchObject({
      streamingStrictSchema: false,
      streamUsageOption: false,
      incrementalStreaming: true,
    });
  });

  it('runs generation non-overlapped when no mode streams incrementally', () => {
    const profile = { id: 'custom-1', kind: 'custom' } as const;
    const table = new CapabilityTable();
    expect(table.generationMode(profile, 'm')).toBe('overlapped');
    table.record(profile, 'm', { incrementalStreaming: false });
    expect(table.generationMode(profile, 'm')).toBe('non-overlapped');
  });
});
