// Command tokens and the exact Windows command line for `.cmd` shims (SPEC §4.4, §4.5).
//
// `.cmd` and `.bat` files cannot be spawned with `shell: false`, and `cmd.exe /d /s /c` still
// parses its command line as a shell would. Verdict therefore serialises that line itself:
// `line = '"' + inner + '"'`, where `inner` is the quoted shim path followed by fixed verb tokens
// and a validated script name. No token is ever escaped; anything that would need escaping is
// refused instead.

import path from 'node:path';
import { PolicyViolationError } from './errors.js';

/** A script name: no leading `-` (option), no shell or `cmd.exe` metacharacter, at most 100 chars. */
export const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9_:][\w:.-]{0,99}$/;

/** Fixed verb tokens that may appear on a package-manager command line. */
export const FIXED_VERB_TOKENS: ReadonlySet<string> = new Set([
  'install',
  'run',
  'start',
  'audit',
  '--json',
]);

/** Characters a `.cmd` shim path may not contain (cmd.exe metacharacters and controls). */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const UNSAFE_SHIM_CHARACTERS = /["%!^&|<>()\u0000-\u001f\u007f]/;

/** How a command is handed to `child_process.spawn` (always with `shell: false`). */
export interface SpawnSpec {
  readonly file: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

export function isValidScriptName(name: string): boolean {
  return SCRIPT_NAME_PATTERN.test(name);
}

export function assertValidScriptName(name: string): void {
  if (!isValidScriptName(name)) {
    throw new PolicyViolationError(
      'invalid_script_name',
      'script name must match ^[A-Za-z0-9_:][\\w:.-]{0,99}$ (no leading "-", no shell characters)',
    );
  }
}

/** Every token is a fixed verb or a valid script name; nothing else reaches a command line. */
export function assertSafeTokens(tokens: readonly string[]): void {
  if (tokens.length === 0) {
    throw new PolicyViolationError('invalid_command', 'command has no verb');
  }
  for (const token of tokens) {
    if (!FIXED_VERB_TOKENS.has(token)) assertValidScriptName(token);
  }
}

/** Refuses a shim path that `cmd.exe` could interpret as anything but a path. */
export function assertSafeShimPath(shimPath: string): void {
  if (!path.win32.isAbsolute(shimPath) || !/^[A-Za-z]:\\/.test(shimPath)) {
    throw new PolicyViolationError('unsafe_shim_path', 'shim path must be an absolute drive path');
  }
  if (UNSAFE_SHIM_CHARACTERS.test(shimPath)) {
    throw new PolicyViolationError(
      'unsafe_shim_path',
      'shim path contains a character cmd.exe would interpret (" % ! ^ & | < > ( ) or a control ' +
        'character); move the package manager to a plain path',
    );
  }
}

/**
 * The argument passed after `/c`: `"` + `"<shim>" <tokens…>` + `"`. With `/s`, cmd.exe strips
 * exactly the outer pair of quotes and runs the rest.
 */
export function serializeCmdShimLine(shimPath: string, tokens: readonly string[]): string {
  assertSafeShimPath(shimPath);
  assertSafeTokens(tokens);
  const inner = [`"${shimPath}"`, ...tokens].join(' ');
  return `"${inner}"`;
}

/** `%SystemRoot%\System32\cmd.exe`; `ComSpec` is not trusted. */
export function systemCmdExe(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(windowsSystemRoot(env), 'System32', 'cmd.exe');
}

/** `%SystemRoot%`, if it is a plain absolute drive path; otherwise `C:\Windows`. */
export function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const value = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? env['windir'];
  if (
    value !== undefined &&
    /^[A-Za-z]:\\[^"%!^&|<>()]*$/.test(value) &&
    !value.includes('..')
  ) {
    return value;
  }
  return 'C:\\Windows';
}

/** The spawn arguments for a `.cmd` shim, per SPEC §4.5. */
export function cmdShimSpawnSpec(
  shimPath: string,
  tokens: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): SpawnSpec {
  const line = serializeCmdShimLine(shimPath, tokens);
  return {
    file: systemCmdExe(env),
    args: ['/d', '/s', '/c', line],
    windowsVerbatimArguments: true,
  };
}
