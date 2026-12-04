// Test credentials and the login page of `verdict run` (SPEC §3.3, §11.1). The CLI never stores
// credentials: it reads them for this run from VERDICT_TEST_USERNAME and VERDICT_TEST_PASSWORD,
// and the login page from `--login-spec <path>`; without that flag, the login form a generated
// `auth` spec describes is used.
import { readFile } from 'node:fs/promises';
import { parseLoginSpec, type AuthStage, type TestCredentialSource } from '@verdict/core';

export const TEST_USERNAME_VARIABLE = 'VERDICT_TEST_USERNAME';
export const TEST_PASSWORD_VARIABLE = 'VERDICT_TEST_PASSWORD';

export interface AuthFlags {
  /** `--login-spec <path>`: a JSON login spec (path, username, password, submit, success). */
  readonly loginSpec?: string | undefined;
}

/**
 * The run's auth stage, or a usage error. `undefined` stage: no credentials, so specs that require
 * authentication are skipped with that reason. Errors never quote the file's content.
 */
export async function buildAuthStage(
  flags: AuthFlags,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly stage: AuthStage | undefined } | { readonly error: string }> {
  const username = env[TEST_USERNAME_VARIABLE]?.trim() ?? '';
  const password = env[TEST_PASSWORD_VARIABLE] ?? '';
  const present = username !== '' && password !== '';
  const credentials: TestCredentialSource = {
    load: () => Promise.resolve({ username, password }),
    // Held for this process only; nothing derived from them is written to disk.
    persistence: 'session',
  };
  const path = flags.loginSpec;
  if (path === undefined) return { stage: present ? { credentials } : undefined };
  if (!present) {
    return {
      error: `--login-spec needs the test credentials in ${TEST_USERNAME_VARIABLE} and ${TEST_PASSWORD_VARIABLE}`,
    };
  }
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { error: `--login-spec: ${path} cannot be read` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: `--login-spec: ${path} is not a JSON document` };
  }
  const parsed = parseLoginSpec(value);
  if (!parsed.ok) return { error: `--login-spec: ${path}: ${parsed.message}` };
  return { stage: { credentials, loginSpec: parsed.spec } };
}
