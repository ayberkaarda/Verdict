/**
 * The dependency audit API (SPEC §4.4, §11.3) as the renderer uses it: `engine.audit.status`,
 * `engine.audit.consent.grant|revoke` and `engine.audit.consents.list`, from `@verdict/shared`.
 *
 * `AuditStatus` adds optional renderer extras the contract does not carry. The consent dialog
 * uses them when present (the preview fixture sends them) and words itself without them, so
 * every shared value is assignable to it.
 */
import type * as Shared from '@verdict/shared';

export type {
  AuditConsentInfo,
  AuditNotRunReason,
  AuditPackageManager,
  AuditRegistrySource,
  AuditSummary,
  FindingVerification,
  ScannerNotRunReason,
  ScannerSummary,
} from '@verdict/shared';

/** What the consent dialog and Settings show for one project folder. */
export type AuditStatus = Shared.AuditStatusInfo & {
  /** Renderer extra: packages listed in the lockfile. */
  packageCount?: number | undefined;
  /** Renderer extra: the first few `name@version` entries, for "Preview list". */
  packageSample?: readonly string[] | undefined;
  /** Renderer extra: where exactly the registry came from (`.npmrc line 1 · registry=…`). */
  registryDetail?: string | undefined;
  /** Renderer extra: the package manager's version (`9.4.0`). */
  packageManagerVersion?: string | undefined;
};
