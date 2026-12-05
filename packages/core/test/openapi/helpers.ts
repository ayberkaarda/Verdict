import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseOpenApi } from '../../src/openapi/parser.js';
import type { ParsedOpenApi } from '../../src/openapi/types.js';

export function fixtureText(name: string, replacements: Record<string, string> = {}): string {
  let text = readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
  for (const [placeholder, value] of Object.entries(replacements)) {
    text = text.replaceAll(placeholder, value);
  }
  return text;
}

export async function parseOk(text: string): Promise<ParsedOpenApi> {
  const result = await parseOpenApi(text);
  if (!result.ok) throw new Error(`parse failed: ${result.code} ${result.message}`);
  return result.document;
}

/** A minimal OpenAPI 3 document with the given paths object. */
export function documentWith(
  paths: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'test', version: '1' },
    paths,
    ...extra,
  });
}

export function jsonResponse(schema: unknown, code = '200') {
  return {
    responses: { [code]: { description: 'ok', content: { 'application/json': { schema } } } },
  };
}
