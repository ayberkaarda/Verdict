// The provider gate refuses a request whose system prompt the run redactor would change, so a
// project value cannot mask part of the prompt-injection guard. That must never refuse ordinary
// projects: typical `.env` values (8+ characters, which is when they join the redactor) do not
// occur in any system prompt template.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRedactor } from '../../../src/security/index.js';

const PROMPTS = fileURLToPath(new URL('../../../src/ai/prompts/', import.meta.url));

const COMMON_ENV_VALUES = [
  'development',
  'production',
  'localhost',
  'http://localhost:3000',
  'http://127.0.0.1:8080',
  '127.0.0.1',
  'postgres',
  'postgresql://postgres:postgres@localhost:5432/app',
  'mongodb://localhost:27017/app',
  'redis://localhost:6379',
  'password',
  'changeme',
  'debug,info',
  'utf8mb4_unicode_ci',
  'Europe/Berlin',
  'America/New_York',
  'no-reply@example.com',
];

describe('system prompt templates', () => {
  const templates = readdirSync(PROMPTS).filter((name) => name.endsWith('.system.md'));

  it('exist', () => {
    expect(templates.length).toBeGreaterThanOrEqual(5);
  });

  it('are not changed by redacting common .env values', () => {
    const redactor = createRedactor({ dynamicSecrets: COMMON_ENV_VALUES });
    for (const name of templates) {
      const text = readFileSync(`${PROMPTS}${name}`, 'utf8');
      expect(redactor.redact(text), name).toBe(text);
    }
  });
});
