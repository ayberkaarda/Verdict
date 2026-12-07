// Engine methods of the dependency-audit consent (SPEC §11.3): status for the consent dialog,
// grant, revoke and the Settings list. Consent is given only here, before a run; a run never asks.
// A grant records nothing when the folder is untrusted, when `path` no longer resolves to the
// `canonicalPath` the dialog showed, or when the freshly resolved registry differs from the origin
// the user agreed to; trust and the folder's identity are checked again right before the write.
// The fresh status is returned either way.

import path from 'node:path';
import type { MethodHandlers } from '@verdict/shared';
import type { SettingsStore } from '../ai/profiles/settings-store.js';
import type { WorkspaceTrustCheck } from '../policy/command-policy.js';
import { PathPolicy } from '../policy/path-policy.js';
import { AuditConsentStore, parseAuditRegistryOrigin } from '../scanner/audit/consent.js';
import type { ReadUserFile } from '../scanner/audit/registry.js';
import { inspectAudit } from '../scanner/audit/status.js';

export type AuditConsentMethod =
  | 'engine.audit.status'
  | 'engine.audit.consent.grant'
  | 'engine.audit.consent.revoke'
  | 'engine.audit.consents.list';

export type AuditConsentHandlers = Pick<Required<MethodHandlers>, AuditConsentMethod>;

export interface AuditConsentHandlerDeps {
  /** Where consents are stored (`security.auditConsents`). */
  readonly settings: SettingsStore;
  /** Workspace trust; e.g. the engine's `WorkspaceTrustStore`. */
  readonly trust: WorkspaceTrustCheck;
  /** Environment for registry resolution. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Home folder for the user `.npmrc`. Default `os.homedir()`. */
  readonly homeDir?: string;
  readonly now?: () => number;
  /** Canonicalises a folder. Default `PathPolicy.create`. */
  readonly openFolder?: (folder: string) => Promise<PathPolicy>;
  /** Applied to the unresolved-registry reason. Default: unchanged. */
  readonly redact?: (text: string) => string;
  /** Reads the user `.npmrc` (tests). */
  readonly readUserFile?: ReadUserFile;
}

/** The four `engine.audit.*` handlers, to be spread into the engine's handler table. */
export function createAuditConsentHandlers(deps: AuditConsentHandlerDeps): AuditConsentHandlers {
  const consents = new AuditConsentStore(deps.settings, deps.now);
  const openFolder = deps.openFolder ?? ((folder: string) => PathPolicy.create(folder));
  const status = (paths: PathPolicy) =>
    inspectAudit(paths, {
      trust: deps.trust,
      consents,
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.readUserFile === undefined ? {} : { readUserFile: deps.readUserFile }),
      ...(deps.redact === undefined ? {} : { redact: deps.redact }),
    });

  return {
    'engine.audit.status': async ({ path: folder }) => status(await openFolder(folder)),

    'engine.audit.consent.grant': async ({ path: folder, canonicalPath, registryOrigin }) => {
      const paths = await openFolder(folder);
      const fresh = await status(paths);
      let agreed: string | null;
      try {
        agreed = parseAuditRegistryOrigin(registryOrigin);
      } catch {
        agreed = null;
      }
      if (
        !fresh.trusted ||
        !fresh.supported ||
        paths.root !== canonicalPath ||
        fresh.packageManager === null ||
        agreed === null ||
        fresh.registry?.origin !== agreed
      ) {
        return fresh;
      }
      // Trust and the folder's identity may have changed during the reads above: check both
      // again, then write without awaiting anything in between.
      const [stillTrusted, again] = await Promise.all([
        Promise.resolve()
          .then(() => deps.trust.isTrusted(paths.root))
          .catch(() => false),
        openFolder(folder).then(
          (policy) => policy.root,
          () => null,
        ),
      ]);
      if (stillTrusted && again === canonicalPath) {
        consents.grant({
          projectPath: canonicalPath,
          registryOrigin: agreed,
          packageManager: fresh.packageManager,
        });
      }
      return status(paths);
    },

    'engine.audit.consent.revoke': async ({ path: folder }) => {
      // A folder that no longer exists can still be forgotten by the path stored for it.
      let key: string;
      try {
        key = (await openFolder(folder)).root;
      } catch {
        key = path.resolve(folder);
      }
      return { revoked: consents.revoke(key) };
    },

    'engine.audit.consents.list': () =>
      Promise.resolve({ consents: consents.list().map((record) => ({ ...record })) }),
  };
}
