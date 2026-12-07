// Package manager and lockfile of a project folder, for the dependency audit (SPEC §4.4, §11.3).
//
// The `packageManager` field of the root package.json decides first; without it the first lockfile
// found at the workspace root does. Only npm, pnpm and Yarn classic can be audited: Yarn Berry
// (`.yarnrc.yml`, `yarn@2+`, or a Berry lockfile) and bun are reported as unsupported. Every read
// goes through the PathPolicy.

import type { AuditPackageManager } from '@verdict/shared';
import type { PathPolicy } from '../../policy/path-policy.js';

/** Lockfiles in the order they are looked for when package.json names no manager. */
export const LOCKFILES: readonly (readonly [string, AuditPackageManager])[] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

const PACKAGE_JSON_MAX_BYTES = 1024 * 1024;
/** Bytes of yarn.lock read to tell a Berry lockfile (`__metadata:`) from a classic one. */
const YARN_LOCK_PROBE_BYTES = 4096;

export type PackageManagerDetection =
  | {
      readonly status: 'supported';
      readonly packageManager: Exclude<AuditPackageManager, 'bun'>;
      /** Lockfile relative to the workspace root (`/` separators). */
      readonly lockfile: string;
      /** package.json names the manager (`packageManager`), so corepack would pick its version. */
      readonly declared: boolean;
    }
  | {
      readonly status: 'unsupported';
      readonly reason: 'no_lockfile' | 'unsupported_package_manager';
      readonly packageManager: AuditPackageManager | null;
      readonly lockfile: string | null;
      /** Short explanation for logs and the consent dialog. */
      readonly detail: string;
    };

interface DeclaredManager {
  readonly name: AuditPackageManager;
  readonly major: number | null;
}

/** Parses `pnpm@9.1.0`, `yarn@1.22.19+sha512.…`; unknown managers are ignored. */
export function parsePackageManagerField(value: unknown): DeclaredManager | null {
  if (typeof value !== 'string') return null;
  const match = /^(npm|pnpm|yarn|bun)(?:@(\d+))?/.exec(value.trim());
  if (match === null) return null;
  const name = match[1] as AuditPackageManager;
  return { name, major: match[2] === undefined ? null : Number(match[2]) };
}

async function readDeclaredManager(paths: PathPolicy): Promise<DeclaredManager | null> {
  if (!(await safeExists(paths, 'package.json'))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await paths.readFile('package.json', { maxBytes: PACKAGE_JSON_MAX_BYTES }));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('packageManager' in parsed)) return null;
  return parsePackageManagerField(parsed.packageManager);
}

async function safeExists(paths: PathPolicy, name: string): Promise<boolean> {
  try {
    return await paths.exists(name);
  } catch {
    // Outside the workspace (a link), unreadable: treated as absent.
    return false;
  }
}

/** True if yarn.lock starts like a Berry lockfile. Unreadable counts as classic. */
async function isBerryLockfile(paths: PathPolicy): Promise<boolean> {
  try {
    const file = await paths.open('yarn.lock');
    try {
      const buffer = Buffer.alloc(Math.min(YARN_LOCK_PROBE_BYTES, file.size));
      await file.handle.read(buffer, 0, buffer.length, 0);
      return /^__metadata:/m.test(buffer.toString('utf8'));
    } finally {
      await file.handle.close();
    }
  } catch {
    return false;
  }
}

function unsupported(
  reason: 'no_lockfile' | 'unsupported_package_manager',
  packageManager: AuditPackageManager | null,
  lockfile: string | null,
  detail: string,
): PackageManagerDetection {
  return { status: 'unsupported', reason, packageManager, lockfile, detail };
}

/** Finds the package manager and lockfile at the workspace root. */
export async function detectPackageManager(paths: PathPolicy): Promise<PackageManagerDetection> {
  const declared = await readDeclaredManager(paths);
  const present: (readonly [string, AuditPackageManager])[] = [];
  for (const entry of LOCKFILES) {
    if (await safeExists(paths, entry[0])) present.push(entry);
  }
  const chosen =
    declared === null ? present[0] : present.find(([, manager]) => manager === declared.name);
  const name = declared?.name ?? chosen?.[1] ?? null;
  const lockfile = chosen?.[0] ?? null;

  if (name === 'bun') {
    return unsupported('unsupported_package_manager', 'bun', lockfile, 'bun has no audit command');
  }
  if (name === 'yarn') {
    const berry =
      (declared?.name === 'yarn' && declared.major !== null && declared.major >= 2) ||
      (await safeExists(paths, '.yarnrc.yml')) ||
      (lockfile !== null && (await isBerryLockfile(paths)));
    if (berry) {
      return unsupported(
        'unsupported_package_manager',
        'yarn',
        lockfile,
        'Yarn 2+ (Berry) audits through its own protocol and is not supported',
      );
    }
  }
  if (name === null || lockfile === null) {
    return unsupported(
      'no_lockfile',
      name,
      null,
      name === null ? 'no lockfile at the project root' : `no ${name} lockfile at the project root`,
    );
  }
  return { status: 'supported', packageManager: name, lockfile, declared: declared !== null };
}
