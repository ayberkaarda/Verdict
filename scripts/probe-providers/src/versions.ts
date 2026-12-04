// Server and runtime versions from each server's own endpoints, read through the provider gate
// (same pinned origin as inference). Anything a server does not report is left out; a server
// that reports nothing gives `null`.
import type { ProviderGate } from '../../../packages/core/dist/index.js';
/** The servers the probe knows. */
export type ServerName = 'lmstudio' | 'llamacpp' | 'vllm' | 'ollama';

export type Versions = Readonly<Record<string, string>>;

const VERSION_TIMEOUT_MS = 10_000;
const MAX_VALUE_CHARS = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function getJson(gate: ProviderGate, path: string): Promise<unknown> {
  try {
    const response = await gate.http.request({
      url: new URL(path, gate.endpoint.origin).href,
      method: 'GET',
      timeoutMs: VERSION_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) return null;
    return JSON.parse(response.text()) as unknown;
  } catch {
    return null;
  }
}

function put(out: Record<string, string>, key: string, value: unknown): void {
  if (typeof value === 'string' && value.trim() !== '') {
    out[key] = value.trim().slice(0, MAX_VALUE_CHARS);
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    out[key] = String(value);
  }
}

export async function serverVersions(
  server: ServerName,
  gate: ProviderGate,
  model: string | null,
): Promise<Versions | null> {
  const out: Record<string, string> = {};
  switch (server) {
    case 'ollama': {
      const body = await getJson(gate, '/api/version');
      if (isRecord(body)) put(out, 'server', body['version']);
      break;
    }
    case 'vllm': {
      const body = await getJson(gate, '/version');
      if (isRecord(body)) put(out, 'server', body['version']);
      break;
    }
    case 'llamacpp': {
      const body = await getJson(gate, '/props');
      if (isRecord(body)) {
        put(out, 'build', body['build_info']);
        put(
          out,
          'contextSize',
          isRecord(body['default_generation_settings'])
            ? body['default_generation_settings']['n_ctx']
            : undefined,
        );
      }
      break;
    }
    case 'lmstudio': {
      // LM Studio reports no server version; its REST API describes the loaded model's runtime.
      const body = await getJson(gate, '/api/v0/models');
      const data = isRecord(body) ? body['data'] : null;
      if (Array.isArray(data)) {
        const entry = (data as unknown[]).find((item) => isRecord(item) && item['id'] === model);
        if (isRecord(entry)) {
          put(out, 'modelFormat', entry['compatibility_type']);
          put(out, 'quantization', entry['quantization']);
          put(out, 'arch', entry['arch']);
          put(out, 'maxContextLength', entry['max_context_length']);
        }
      }
      break;
    }
  }
  return Object.keys(out).length === 0 ? null : out;
}
