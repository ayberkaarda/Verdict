import { parseEnv } from 'node:util';

// Extract records before parsing so overwritten assignments also contribute their values.
// A quoted record can span lines and contain text that itself looks like an assignment.
const ASSIGNMENT =
  /^[\t ]*(?:export[\t ]+|)[A-Za-z_][A-Za-z0-9_]*[\t ]*=[\t ]*(?:"[^"]*"|'[^']*'|`[^`]*`|[^#\r\n]*)/gm;

export function loadDotEnvSecrets(files: { name: string; content: string }[]): string[] {
  const secrets: string[] = [];
  for (const file of files) {
    const name = file.name.split(/[/\\]/).at(-1);
    if (!name?.startsWith('.env') || name === '.env.example') continue;

    for (const [assignment] of file.content.replace(/^\uFEFF/, '').matchAll(ASSIGNMENT)) {
      for (const value of Object.values(parseEnv(assignment))) {
        if (typeof value === 'string' && value.length >= 8) secrets.push(value);
      }
    }
  }
  return secrets;
}
