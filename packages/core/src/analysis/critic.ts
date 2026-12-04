// FindingCritic (SPEC §8.5): deterministic checks on a finding draft, without another LLM call.
//   1. Files: each affected file must open through PathPolicy; others are dropped. The verified
//      files are read once through their verified handles.
//   2. Observations: each must cite at least one evidence ID present in the bundle; IDs that are
//      not are removed, and an observation left without any is dropped.
//   3. Patch: parsed with `diff.parsePatch`; every header path must be portable and
//      workspace-relative as written (no absolute path, drive, backslash, `.` or `..` component),
//      checked before any resolution, and both header paths must resolve to the same verified
//      file. Creations, deletions, renames, copies, binary and `/dev/null` headers are rejected,
//      also when only a git extended header line announces them. Each file patch is applied in
//      memory with `diff.applyPatch` (strict context, no fuzz) to that file's verified contents.
//   4. Confidence: capped at 0.5 without a surviving observation, reduced by 0.2 when the patch
//      does not apply or was rejected, reduced by 0.1 when every affected file was dropped.
// The check results become `critic_json`.
import { applyPatch, parsePatch, type StructuredPatch } from 'diff';
import type { PatchStatus } from '@verdict/shared';
import { PolicyViolationError } from '../policy/errors.js';
import type { VerifiedFile } from '../policy/path-policy.js';
import type { EvidenceItem } from './failure-types.js';
import type { FindingDraft, LlmObservation } from './finding-schema.js';

/** Largest file the critic reads to check a patch against. */
export const CRITIC_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Confidence cap when no observation cites valid evidence. */
export const NO_OBSERVATION_CAP = 0.5;
/** Reduction when the patch does not apply or was rejected. */
export const PATCH_PENALTY = 0.2;
/** Reduction when every affected file was dropped. */
export const FILES_DROPPED_PENALTY = 0.1;

/** The part of PathPolicy the critic uses. */
export interface CriticPathPolicy {
  open(input: string): Promise<VerifiedFile>;
  resolve(input: string): Promise<string>;
  relative(canonicalPath: string): string;
}

export interface FindingCriticOptions {
  readonly pathPolicy: CriticPathPolicy;
  /** Reads a verified file's contents through its handle. Default: the whole file as UTF-8. */
  readonly readFile?: (file: VerifiedFile) => Promise<string>;
  readonly maxFileBytes?: number;
}

export type FileDropReason =
  'not_found' | 'outside_workspace' | 'not_a_file' | 'too_large' | 'unreadable';

export type FilePatchStatus = 'applies' | 'does_not_apply' | 'rejected';

export type FilePatchRejection =
  | 'missing_header'
  | 'create'
  | 'delete'
  | 'rename'
  | 'copy'
  | 'binary'
  | 'header_mismatch'
  | 'unverified_file'
  | 'duplicate_file'
  | 'no_hunks'
  /** A header path is absolute, has a drive, a backslash, or a `.`/`..`/empty component. */
  | 'unsafe_path';

export interface FilePatchResult {
  /** Header paths as written in the patch (prefixes kept). */
  readonly oldPath: string | null;
  readonly newPath: string | null;
  /** The verified workspace-relative file the patch targets, when it resolved to one. */
  readonly file: string | null;
  readonly status: FilePatchStatus;
  readonly reason?: FilePatchRejection;
  readonly hunks: number;
}

/** The `critic_json` document stored with the finding (SPEC §8.5). */
export interface CriticReport {
  readonly version: 1;
  readonly files: {
    readonly kept: readonly string[];
    readonly dropped: readonly { readonly path: string; readonly reason: FileDropReason }[];
  };
  readonly observations: {
    readonly kept: number;
    readonly dropped: readonly { readonly index: number; readonly invalidIds: readonly string[] }[];
    /** IDs removed from observations that survived through another valid ID. */
    readonly removedIds: readonly { readonly index: number; readonly ids: readonly string[] }[];
  };
  readonly patch: {
    readonly status: PatchStatus;
    /** Why the patch as a whole was rejected (`unparseable`, `empty`, or a file rejection). */
    readonly reason?: string;
    readonly files: readonly FilePatchResult[];
  };
  readonly confidence: {
    readonly original: number;
    readonly final: number;
    readonly adjustments: readonly string[];
  };
}

export interface CriticResult {
  /** The finding after the checks: only verified files and valid observations; no rejected patch. */
  readonly finding: FindingDraft;
  readonly patchStatus: PatchStatus;
  readonly critic: CriticReport;
  /** {@link critic} serialised for `findings.critic_json`. */
  readonly criticJson: string;
}

interface VerifiedSource {
  readonly canonical: string;
  readonly relative: string;
  readonly contents: string;
}

function errorCode(error: unknown): string | null {
  if (error instanceof PolicyViolationError) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function dropReason(error: unknown): FileDropReason {
  switch (errorCode(error)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'not_found';
    case 'outside_workspace':
    case 'invalid_path':
      return 'outside_workspace';
    case 'not_a_file':
    case 'EISDIR':
      return 'not_a_file';
    case 'file_too_large':
      return 'too_large';
    default:
      return 'unreadable';
  }
}

function round(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
}

/** Strips one leading `a/` (old header) or `b/` (new header) prefix. */
function stripPrefix(name: string, prefix: 'a/' | 'b/'): string {
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function isDevNull(name: string): boolean {
  return name === '/dev/null' || name === 'dev/null' || name.toLowerCase() === 'nul';
}

/**
 * Whether a header path, as written, is a portable workspace-relative path: no absolute or drive
 * path, no backslash or colon, no empty, `.` or `..` component. Checked before resolution, so a
 * path that would canonicalise back to a verified file is still refused.
 */
function portableHeader(name: string, prefix: 'a/' | 'b/'): boolean {
  if (name.startsWith('/') || name.includes('\\') || name.includes(':')) return false;
  const segments = stripPrefix(name, prefix).split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Git extended header lines that announce a change the critic never accepts. */
const EXTENDED_MARKERS: readonly (readonly [RegExp, FilePatchRejection])[] = [
  [/^GIT binary patch$/m, 'binary'],
  [/^Binary files .* differ$/m, 'binary'],
  [/^(?:rename (?:from|to)|similarity index|dissimilarity index) /m, 'rename'],
  [/^copy (?:from|to) /m, 'copy'],
  [/^new file mode /m, 'create'],
  [/^deleted file mode /m, 'delete'],
];

function extendedMarker(text: string): FilePatchRejection | null {
  for (const [pattern, reason] of EXTENDED_MARKERS) if (pattern.test(text)) return reason;
  return null;
}

/** Structural reasons to reject one file patch before its paths are resolved. */
function structuralRejection(patch: StructuredPatch): FilePatchRejection | null {
  if (patch.oldFileName === undefined || patch.newFileName === undefined) return 'missing_header';
  if (isDevNull(patch.oldFileName)) return 'create';
  if (isDevNull(patch.newFileName)) return 'delete';
  if (patch.isCreate === true) return 'create';
  if (patch.isDelete === true) return 'delete';
  if (patch.isRename === true) return 'rename';
  if (patch.isCopy === true) return 'copy';
  if (patch.isBinary === true) return 'binary';
  if (patch.hunks.length === 0) return 'no_hunks';
  return null;
}

export class FindingCritic {
  private readonly policy: CriticPathPolicy;
  private readonly readFile: (file: VerifiedFile) => Promise<string>;
  private readonly maxFileBytes: number;

  constructor(options: FindingCriticOptions) {
    this.policy = options.pathPolicy;
    this.maxFileBytes = options.maxFileBytes ?? CRITIC_MAX_FILE_BYTES;
    this.readFile = options.readFile ?? (async (file) => await file.handle.readFile('utf8'));
  }

  /**
   * Checks `draft` against the bundle's evidence (`evidence` items or their IDs) and the
   * workspace. Never throws for a bad draft; every problem becomes part of the report.
   */
  async review(
    draft: FindingDraft,
    evidence: Iterable<EvidenceItem | string>,
  ): Promise<CriticResult> {
    const evidenceIds = new Set<string>();
    for (const item of evidence) evidenceIds.add(typeof item === 'string' ? item : item.id);

    // 1. Files
    const verified: VerifiedSource[] = [];
    const droppedFiles: { path: string; reason: FileDropReason }[] = [];
    for (const path of draft.affectedFiles) {
      const outcome = await this.verify(path);
      if ('reason' in outcome) {
        droppedFiles.push({ path, reason: outcome.reason });
      } else if (!verified.some((file) => file.canonical === outcome.canonical)) {
        verified.push(outcome);
      }
    }

    // 2. Observations
    const observations: LlmObservation[] = [];
    const droppedObservations: { index: number; invalidIds: string[] }[] = [];
    const removedIds: { index: number; ids: string[] }[] = [];
    draft.observations.forEach((observation, index) => {
      const valid = observation.evidenceIds.filter((id) => evidenceIds.has(id));
      const invalid = observation.evidenceIds.filter((id) => !evidenceIds.has(id));
      if (valid.length === 0) {
        droppedObservations.push({ index, invalidIds: invalid });
        return;
      }
      if (invalid.length > 0) removedIds.push({ index, ids: invalid });
      observations.push({ text: observation.text, evidenceIds: [...new Set(valid)] });
    });

    // 3. Patch
    const patch = await this.checkPatch(draft.patch, verified);

    // 4. Confidence
    const original = round(draft.confidence);
    let confidence = original;
    const adjustments: string[] = [];
    if (observations.length === 0 && confidence > NO_OBSERVATION_CAP) {
      confidence = NO_OBSERVATION_CAP;
      adjustments.push(
        `capped at ${String(NO_OBSERVATION_CAP)}: no observation cites valid evidence`,
      );
    }
    if (patch.status === 'does_not_apply' || patch.status === 'rejected') {
      confidence -= PATCH_PENALTY;
      adjustments.push(
        `-${String(PATCH_PENALTY)}: the patch ${patch.status === 'rejected' ? 'was rejected' : 'does not apply'}`,
      );
    }
    if (draft.affectedFiles.length > 0 && verified.length === 0) {
      confidence -= FILES_DROPPED_PENALTY;
      adjustments.push(`-${String(FILES_DROPPED_PENALTY)}: every affected file was dropped`);
    }
    confidence = round(confidence);

    const critic: CriticReport = {
      version: 1,
      files: { kept: verified.map((file) => file.relative), dropped: droppedFiles },
      observations: { kept: observations.length, dropped: droppedObservations, removedIds },
      patch,
      confidence: { original, final: confidence, adjustments },
    };
    const base: FindingDraft = {
      title: draft.title,
      severity: draft.severity,
      confidence,
      category: draft.category,
      observations,
      hypothesis: draft.hypothesis,
      affectedFiles: verified.map((file) => file.relative),
      recommendation: draft.recommendation,
      reproductionSteps: draft.reproductionSteps,
    };
    // A rejected patch is not shown, only the reason.
    const finding =
      draft.patch !== undefined && patch.status !== 'rejected' && patch.status !== 'none'
        ? { ...base, patch: draft.patch }
        : base;
    return { finding, patchStatus: patch.status, critic, criticJson: JSON.stringify(critic) };
  }

  /** Opens one affected file through PathPolicy and reads it through the verified handle. */
  private async verify(path: string): Promise<VerifiedSource | { reason: FileDropReason }> {
    if (path.trim() === '' || path.includes('\0')) return { reason: 'outside_workspace' };
    let file: VerifiedFile;
    try {
      file = await this.policy.open(path);
    } catch (error) {
      return { reason: dropReason(error) };
    }
    try {
      if (file.size > this.maxFileBytes) return { reason: 'too_large' };
      const contents = await this.readFile(file);
      return { canonical: file.path, relative: this.policy.relative(file.path), contents };
    } catch (error) {
      return { reason: dropReason(error) };
    } finally {
      await file.handle.close();
    }
  }

  /** Resolves a header path to one of the verified files, or `null`. */
  private async headerFile(
    name: string,
    verified: readonly VerifiedSource[],
  ): Promise<VerifiedSource | null> {
    let canonical: string;
    try {
      canonical = await this.policy.resolve(name);
    } catch {
      return null;
    }
    return verified.find((file) => file.canonical === canonical) ?? null;
  }

  private async checkPatch(
    text: string | undefined,
    verified: readonly VerifiedSource[],
  ): Promise<CriticReport['patch']> {
    if (text === undefined || text.trim() === '') return { status: 'none', files: [] };
    let patches: StructuredPatch[];
    try {
      patches = parsePatch(text);
    } catch {
      return { status: 'rejected', reason: 'unparseable', files: [] };
    }
    if (patches.length === 0) return { status: 'rejected', reason: 'empty', files: [] };

    const results: FilePatchResult[] = [];
    const targeted = new Set<string>();
    for (const patch of patches) {
      const oldPath = patch.oldFileName ?? null;
      const newPath = patch.newFileName ?? null;
      const hunks = patch.hunks.length;
      const reject = (reason: FilePatchRejection, file: string | null = null): void => {
        results.push({ oldPath, newPath, file, status: 'rejected', reason, hunks });
      };
      const structural = structuralRejection(patch);
      if (structural !== null || oldPath === null || newPath === null) {
        reject(structural ?? 'missing_header');
        continue;
      }
      if (!portableHeader(oldPath, 'a/') || !portableHeader(newPath, 'b/')) {
        reject('unsafe_path');
        continue;
      }
      const from = await this.headerFile(stripPrefix(oldPath, 'a/'), verified);
      const to = await this.headerFile(stripPrefix(newPath, 'b/'), verified);
      if (from === null || to === null) {
        reject('unverified_file', from?.relative ?? to?.relative ?? null);
        continue;
      }
      if (from.canonical !== to.canonical) {
        reject('header_mismatch');
        continue;
      }
      if (targeted.has(from.canonical)) {
        reject('duplicate_file', from.relative);
        continue;
      }
      targeted.add(from.canonical);
      let applied: string | false;
      try {
        applied = applyPatch(from.contents, patch, { fuzzFactor: 0 });
      } catch {
        applied = false;
      }
      results.push({
        oldPath,
        newPath,
        file: from.relative,
        status: applied === false ? 'does_not_apply' : 'applies',
        hunks,
      });
    }

    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected !== undefined) {
      return { status: 'rejected', reason: rejected.reason ?? 'rejected', files: results };
    }
    // A marker the parser did not attach to a file patch still rejects the whole patch.
    const marker = extendedMarker(text);
    if (marker !== null) return { status: 'rejected', reason: marker, files: results };
    const status: PatchStatus = results.every((result) => result.status === 'applies')
      ? 'applies'
      : 'does_not_apply';
    return { status, files: results };
  }
}

/** Runs the critic once with the given options. */
export function critiqueFinding(
  draft: FindingDraft,
  evidence: Iterable<EvidenceItem | string>,
  options: FindingCriticOptions,
): Promise<CriticResult> {
  return new FindingCritic(options).review(draft, evidence);
}
