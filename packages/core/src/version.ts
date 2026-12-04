import { readFileSync } from 'node:fs';

function readPackageVersion(): string {
  // package.json sits next to both src/ and dist/.
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('@verdict/core package.json has no version');
  }
  return parsed.version;
}

/** Version of the engine, taken from the @verdict/core package.json. */
export const ENGINE_VERSION: string = readPackageVersion();
