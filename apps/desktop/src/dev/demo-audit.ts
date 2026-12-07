/**
 * Development fixture: the dependency audit of the preview's projects (SPEC §4.4, §11.3).
 * northwind-shop has never been asked, pocket-ledger moved to a private registry after consent,
 * relay-chat is consented, fieldnotes-blog uses bun (unsupported) and atlas-admin is untrusted.
 * Like the engine, a grant records nothing unless the folder is trusted and the registry it
 * resolves now is the one the dialog showed. Never part of the desktop build's runtime.
 */
import type {
  AuditConsentInfo,
  AuditPackageManager,
  AuditRegistrySource,
  AuditStatus,
} from '../engine/audit-types';
import { DEMO_PROJECT_PATH } from './demo-run';

const NPMJS = 'https://registry.npmjs.org';
const DAY = 86_400_000;

interface DemoProjectAudit {
  packageManager: AuditPackageManager;
  version: string;
  lockfile: string | null;
  supported: boolean;
  registry: { origin: string; source: AuditRegistrySource };
  registryDetail?: string;
  packageCount: number;
  packageSample?: readonly string[];
}

const LOCKFILE: Readonly<Record<AuditPackageManager, string>> = {
  pnpm: 'pnpm-lock.yaml',
  npm: 'package-lock.json',
  yarn: 'yarn.lock',
  bun: 'bun.lockb',
};

const PROJECTS: Readonly<Record<string, DemoProjectAudit>> = {
  [DEMO_PROJECT_PATH]: {
    packageManager: 'pnpm',
    version: '9.4.0',
    lockfile: 'pnpm-lock.yaml',
    supported: true,
    registry: { origin: NPMJS, source: 'default' },
    packageCount: 1284,
    packageSample: [
      '@tanstack/react-query@5.56.2',
      'express@4.19.2',
      'lodash@4.17.20',
      'pg@8.12.0',
      'react@18.3.1',
      'react-dom@18.3.1',
      'vite@5.4.8',
      'zod@3.23.8',
    ],
  },
  'D:\\work\\pocket-ledger': {
    packageManager: 'npm',
    version: '10.8.2',
    lockfile: 'package-lock.json',
    supported: true,
    registry: { origin: 'https://npm.pkg.github.com', source: 'project_npmrc' },
    registryDetail: '.npmrc line 1 · registry=https://npm.pkg.github.com',
    packageCount: 642,
  },
  'D:\\work\\relay-chat': {
    packageManager: 'pnpm',
    version: '9.1.1',
    lockfile: 'pnpm-lock.yaml',
    supported: true,
    registry: { origin: NPMJS, source: 'default' },
    packageCount: 812,
  },
  'D:\\sites\\fieldnotes-blog': {
    packageManager: 'bun',
    version: '1.1.20',
    lockfile: 'bun.lockb',
    supported: false,
    registry: { origin: NPMJS, source: 'default' },
    packageCount: 233,
  },
  'D:\\work\\atlas-admin': {
    packageManager: 'pnpm',
    version: '9.4.0',
    lockfile: 'pnpm-lock.yaml',
    supported: true,
    registry: { origin: NPMJS, source: 'default' },
    packageCount: 901,
  },
};

const FALLBACK: DemoProjectAudit = {
  packageManager: 'npm',
  version: '10.8.2',
  lockfile: 'package-lock.json',
  supported: true,
  registry: { origin: NPMJS, source: 'default' },
  packageCount: 310,
};

export interface DemoAudit {
  status: (path: string) => AuditStatus;
  grant: (path: string, shown: AuditStatus) => AuditStatus;
  revoke: (path: string) => boolean;
  list: () => AuditConsentInfo[];
}

export function createDemoAudit(options: {
  isTrusted: (path: string) => boolean;
  now?: number;
  /** Start without stored consents. */
  empty?: boolean;
  /** northwind-shop moved to a private registry after its audit was allowed. */
  demoRegistryChanged?: boolean;
}): DemoAudit {
  const now = options.now ?? Date.now();
  const consents = new Map<string, AuditConsentInfo>(
    options.empty === true
      ? []
      : [
          [
            'D:\\work\\pocket-ledger',
            {
              projectPath: 'D:\\work\\pocket-ledger',
              registryOrigin: NPMJS,
              packageManager: 'npm',
              grantedAt: now - 12 * DAY,
            },
          ],
          [
            'D:\\work\\relay-chat',
            {
              projectPath: 'D:\\work\\relay-chat',
              registryOrigin: NPMJS,
              packageManager: 'pnpm',
              grantedAt: now - 30 * DAY,
            },
          ],
        ],
  );

  const moved = options.demoRegistryChanged === true;
  if (moved) {
    consents.set(DEMO_PROJECT_PATH, {
      projectPath: DEMO_PROJECT_PATH,
      registryOrigin: NPMJS,
      packageManager: 'pnpm',
      grantedAt: now - 9 * DAY,
    });
  }
  const projectOf = (path: string): DemoProjectAudit => {
    const project = PROJECTS[path] ?? FALLBACK;
    return moved && path === DEMO_PROJECT_PATH
      ? {
          ...project,
          registry: { origin: 'https://npm.pkg.github.com', source: 'project_npmrc' },
          registryDetail: '.npmrc line 1 · registry=https://npm.pkg.github.com',
        }
      : project;
  };

  const status = (path: string): AuditStatus => {
    const project = projectOf(path);
    const consent = consents.get(path);
    const lockfile = project.lockfile ?? LOCKFILE[project.packageManager];
    return {
      canonicalPath: path,
      trusted: options.isTrusted(path),
      packageManager: project.packageManager,
      lockfile,
      supported: project.supported,
      registry: project.registry,
      unresolvedReason: null,
      consent:
        consent === undefined
          ? null
          : { registryOrigin: consent.registryOrigin, grantedAt: consent.grantedAt },
      consented: consent?.registryOrigin === project.registry.origin,
      // Worded like the engine's consent text.
      consentText:
        `Verdict will run "${project.packageManager} audit --json" in this project. ${project.packageManager} sends ` +
        `the names and versions of every dependency in ${lockfile} to ${project.registry.origin}. Scoped ` +
        `registries (@scope:registry) are ignored: scoped packages are sent to ${project.registry.origin} ` +
        `as well. The package manager also sends the registry credentials configured in .npmrc, if ` +
        `any. The consent covers only ${project.registry.origin}; if the project's registry changes, Verdict ` +
        `asks again.`,
      packageCount: project.packageCount,
      packageManagerVersion: project.version,
      ...(project.packageSample === undefined ? {} : { packageSample: project.packageSample }),
      ...(project.registryDetail === undefined ? {} : { registryDetail: project.registryDetail }),
    };
  };

  return {
    status,
    grant(path, shown) {
      // Like the engine: the selected folder must still resolve to the canonical one shown.
      const fresh = status(path);
      if (
        fresh.canonicalPath !== shown.canonicalPath ||
        !fresh.trusted ||
        !fresh.supported ||
        fresh.registry === null ||
        fresh.registry.origin !== shown.registry?.origin
      ) {
        return fresh;
      }
      consents.set(shown.canonicalPath, {
        projectPath: shown.canonicalPath,
        registryOrigin: fresh.registry.origin,
        packageManager: fresh.packageManager ?? 'npm',
        grantedAt: Date.now(),
      });
      return status(shown.canonicalPath);
    },
    revoke(path) {
      return consents.delete(path);
    },
    list() {
      return [...consents.values()].sort((a, b) => a.projectPath.localeCompare(b.projectPath));
    },
  };
}
