import { z } from 'zod';

// This module imports only zod: the allowlist generator loads it directly with Node's type
// stripping, which does not resolve sibling `.js` specifiers to their `.ts` sources. Schemas the
// contract needs are therefore defined here; `events/` builds on them.

const ContractIdSchema = z.string().min(1).max(200);
const PathText = z.string().min(1).max(4096);

/** Same values as `RunModeValues` in domain/enums (checked at compile time in events/). */
export const ContractRunModeSchema = z.enum(['quick', 'standard', 'deep']);

/** What a run tests: a project Verdict launches, or an app that is already running (SPEC §4.6). */
export const RunTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('managed'), projectPath: PathText }),
  z.strictObject({
    kind: z.literal('attach'),
    url: z.string().min(1).max(2048),
    /** Optional folder for read-only discovery (routes, OpenAPI, source maps). */
    projectPath: PathText.optional(),
  }),
]);
export type RunTarget = z.infer<typeof RunTargetSchema>;

/** Workspace trust state (SPEC §4.8): `changed` means scripts or lockfile differ from the grant. */
export const WorkspaceTrustStateSchema = z.enum(['trusted', 'untrusted', 'changed']);
export type WorkspaceTrustState = z.infer<typeof WorkspaceTrustStateSchema>;

export const WorkspaceScriptSchema = z.object({
  /** Package directory relative to the root with `/` separators; `''` is the root package. */
  package: z.string(),
  name: z.string(),
  body: z.string(),
  /** Highlighted markers (`rm`, `curl`, `sudo`, `|`, `;`, `&&`); information, not a check. */
  markers: z.array(z.string()),
  /**
   * Against the active grant: `true` when the script is new or its body differs. Absent when the
   * folder has no grant or the grant predates the per-script comparison.
   */
  changed: z.boolean().optional(),
});
export type WorkspaceScript = z.infer<typeof WorkspaceScriptSchema>;

export const LaunchPreviewSchema = z.object({
  services: z.array(z.object({ name: z.string(), cwd: z.string(), command: z.string() })),
});
export type LaunchPreview = z.infer<typeof LaunchPreviewSchema>;

/** What the trust prompt shows: canonical path, scripts, launch plan and what changed. */
export const WorkspaceTrustStatusSchema = z.object({
  canonicalPath: z.string(),
  state: WorkspaceTrustStateSchema,
  scriptsHash: z.string(),
  lockfileHash: z.string().nullable(),
  scriptsChanged: z.boolean(),
  lockfileChanged: z.boolean(),
  trustedAt: z.int().nonnegative().nullable(),
  scripts: z.array(WorkspaceScriptSchema),
  /** Resolved launch commands; null when no launch plan could be derived. */
  launchPlan: LaunchPreviewSchema.nullable(),
  /** Scripts the active grant covered that no longer exist; absent like `changed`. */
  removedScripts: z.array(z.object({ package: z.string(), name: z.string() })).optional(),
});
export type WorkspaceTrustStatus = z.infer<typeof WorkspaceTrustStatusSchema>;

export type Exposure = 'renderer' | 'internal' | 'shell-local';

export function defineMethod<
  Name extends string,
  Params extends z.ZodType,
  Result extends z.ZodType,
  MethodExposure extends Exposure,
>(name: Name, definition: { params: Params; result: Result; exposure: MethodExposure }) {
  const { params, result, exposure } = definition;
  return Object.freeze({ name, params, result, exposure });
}

export const contract = Object.freeze({
  'engine.ping': defineMethod('engine.ping', {
    params: z.object({ message: z.string().max(200) }),
    result: z.object({
      message: z.string(),
      engineVersion: z.string(),
      receivedAt: z.number().int(),
    }),
    exposure: 'renderer',
  }),
  'engine.shutdown': defineMethod('engine.shutdown', {
    params: z.strictObject({}),
    result: z.object({ ok: z.literal(true) }),
    exposure: 'internal',
  }),
  /** Starts a run; its events arrive as `engine.event` notifications (SPEC §3.6). */
  'engine.run.start': defineMethod('engine.run.start', {
    params: z.strictObject({
      target: RunTargetSchema,
      mode: ContractRunModeSchema.default('quick'),
      /** Per-run confirmation of a non-loopback attach URL; the setting must also allow it. */
      confirmNonLoopback: z.boolean().optional(),
    }),
    /** A refused run (untrusted folder, non-loopback URL, bad target) starts nothing. */
    result: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), runId: ContractIdSchema }),
      z.object({
        ok: z.literal(false),
        code: z.enum(['workspace_untrusted', 'non_loopback_refused', 'invalid_target']),
        message: z.string(),
      }),
    ]),
    exposure: 'renderer',
  }),
  'engine.run.cancel': defineMethod('engine.run.cancel', {
    params: z.strictObject({ runId: ContractIdSchema }),
    /** `false` when the run is unknown or already finished. */
    result: z.object({ cancelled: z.boolean() }),
    exposure: 'renderer',
  }),
  'engine.workspace.trustStatus': defineMethod('engine.workspace.trustStatus', {
    params: z.strictObject({ path: z.string().min(1).max(4096) }),
    result: WorkspaceTrustStatusSchema,
    exposure: 'renderer',
  }),
  /**
   * Records trust for the folder. The hashes are the ones the prompt showed; if the folder changed
   * since, nothing is recorded and the fresh status (not `trusted`) is returned, so the prompt is
   * shown again (SPEC §4.8).
   */
  'engine.workspace.trust': defineMethod('engine.workspace.trust', {
    params: z.strictObject({
      path: z.string().min(1).max(4096),
      /**
       * The canonical path the prompt showed. When given, nothing is recorded unless `path` still
       * resolves to exactly this folder.
       */
      canonicalPath: z.string().min(1).max(4096).optional(),
      scriptsHash: z.string().max(200),
      lockfileHash: z.string().max(200).nullable(),
    }),
    result: WorkspaceTrustStatusSchema,
    exposure: 'renderer',
  }),
  'shell.pickFolder': defineMethod('shell.pickFolder', {
    params: z.strictObject({ title: z.string().max(120).optional() }),
    result: z.object({ path: z.string().nullable() }),
    exposure: 'shell-local',
  }),
});

export type MethodName = keyof typeof contract;
export type ParamsOf<N extends MethodName> = z.infer<(typeof contract)[N]['params']>;
export type ResultOf<N extends MethodName> = z.infer<(typeof contract)[N]['result']>;
