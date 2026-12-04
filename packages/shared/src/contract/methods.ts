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

// Provider management (SPEC §3.5, §4.8, §10). An API key or a test credential travels only in the
// params of the method that stores it; no result carries one back, only whether one is stored and
// where it lives. Origins in results are WHATWG origins (`scheme://host[:port]`, default port
// omitted), the form `new URL(baseUrl).origin` gives.

/** Roles that pick their own profile and model. */
export const LlmRoleSchema = z.enum(['planner', 'analyzer']);
/** Where a profile's endpoint (or model) runs, which decides consent and the badge. */
export const EndpointLocalitySchema = z.enum(['local', 'user-trusted', 'cloud']);
export const ProviderAdapterSchema = z.enum(['ollama', 'openai-compatible', 'anthropic']);
/** Where a stored secret lives: the OS keyring, or memory for this session when there is none. */
export const SecretPersistenceSchema = z.enum(['keyring', 'session']);

const ProfileIdParam = z.string().min(1).max(100);
const ModelName = z.string().min(1).max(200);
const OriginParam = z.string().min(1).max(2048);

/** A provider profile as front ends see it: never its key, only whether one is stored. */
export const ProviderProfileInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  adapter: ProviderAdapterSchema,
  baseUrl: z.string(),
  locality: EndpointLocalitySchema,
  /** A key is stored for the profile's current origin. */
  keyStored: z.boolean(),
  builtIn: z.boolean(),
  /** Where a key for this profile is (or would be) kept. */
  keyStorage: SecretPersistenceSchema.optional(),
  /** The model a role gets when it picks this profile without naming one. */
  defaultModel: z.string().optional(),
});

/** A new profile (no `id`) or an edit of an existing one. The adapter of a profile is fixed. */
export const ProviderProfileDraftSchema = z.strictObject({
  id: ProfileIdParam.optional(),
  label: z.string().trim().min(1).max(80),
  adapter: ProviderAdapterSchema,
  baseUrl: z.string().trim().min(1).max(2048),
  /** Empty clears the default model. */
  defaultModel: z.string().trim().max(200).optional(),
});

export const ProviderModelInfoSchema = z.object({
  id: z.string(),
  /** Runs off the machine although the endpoint is loopback (Ollama cloud-backed models). */
  cloudBacked: z.boolean(),
});

export const RoleBindingSchema = z.object({
  profileId: ProfileIdParam,
  model: z.string().max(200),
});

/** `null`: the role has no model (Quick then runs deterministic checks only). */
export const RoleBindingsSchema = z.object({
  planner: RoleBindingSchema.nullable(),
  analyzer: RoleBindingSchema.nullable(),
});

export const CloudConsentStatusSchema = z.object({
  origin: z.string(),
  granted: z.boolean(),
  /** Epoch ms of the grant. */
  grantedAt: z.number().int().optional(),
});

export const ProviderTestResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    latencyMs: z.number().nonnegative(),
    /** The asked-for model is in the endpoint's model list (always true when none was named). */
    modelAvailable: z.boolean(),
  }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

export const CalibrationEstimateSchema = z.object({
  tokensPerSec: z.number().nonnegative(),
  /** Calibrated generated-test estimate per mode (SPEC §3.5 `calibratedMaxTests`). */
  estimatedTests: z.partialRecord(ContractRunModeSchema, z.number().int().nonnegative()),
  /** Epoch ms of the measurement. */
  measuredAt: z.number().int(),
  /** The server reported no token usage; tokens were estimated from the text. */
  estimated: z.boolean(),
});

/** Test credentials (SPEC §10, §11.1): only whether they exist and where they live. */
export const TestCredentialsStatusSchema = z.object({
  stored: z.boolean(),
  persistence: SecretPersistenceSchema,
  /** Why secrets are kept for this session only, when they are. */
  sessionReason: z.string().nullable(),
});

const ProfileRef = z.strictObject({ profileId: ProfileIdParam });
const ProfileModelRef = z.strictObject({ profileId: ProfileIdParam, model: ModelName });
const OriginRef = z.strictObject({ origin: OriginParam });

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
  /**
   * The answer to a run's "model unreachable" question (SPEC §3.5): `proceed: true` continues
   * without a model, `false` stops the run (`cancelled`, with the reason). `accepted` is `false`
   * when the run is not waiting for an answer (unknown, finished, already answered or timed out).
   */
  'engine.run.llmFallback.answer': defineMethod('engine.run.llmFallback.answer', {
    params: z.strictObject({ runId: ContractIdSchema, proceed: z.boolean() }),
    result: z.object({ accepted: z.boolean() }),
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
  /** Built-in profiles first, then custom ones. */
  'engine.providers.list': defineMethod('engine.providers.list', {
    params: z.strictObject({}),
    result: z.object({ profiles: z.array(ProviderProfileInfoSchema) }),
    exposure: 'renderer',
  }),
  /**
   * Adds a custom profile or edits one. A base URL on another origin clears the profile's key
   * binding before anything can use it; a plain-http non-loopback base URL is refused.
   */
  'engine.providers.save': defineMethod('engine.providers.save', {
    params: ProviderProfileDraftSchema,
    result: ProviderProfileInfoSchema,
    exposure: 'renderer',
  }),
  /**
   * Stores the key for the profile's current origin; it never comes back. With `origin` (the one
   * the key form showed), nothing is stored unless it is still the profile's current origin.
   */
  'engine.providers.setKey': defineMethod('engine.providers.setKey', {
    params: z.strictObject({
      profileId: ProfileIdParam,
      key: z.string().min(1).max(4096),
      origin: OriginParam.optional(),
    }),
    result: ProviderProfileInfoSchema,
    exposure: 'renderer',
  }),
  'engine.providers.removeKey': defineMethod('engine.providers.removeKey', {
    params: ProfileRef,
    result: ProviderProfileInfoSchema,
    exposure: 'renderer',
  }),
  /** The endpoint's model list; refused before consent for a cloud origin. */
  'engine.providers.models': defineMethod('engine.providers.models', {
    params: ProfileRef,
    result: z.object({ models: z.array(ProviderModelInfoSchema) }),
    exposure: 'renderer',
  }),
  /** `[Test connection]`: sends nothing to a cloud origin before its consent. */
  'engine.providers.test': defineMethod('engine.providers.test', {
    params: z.strictObject({ profileId: ProfileIdParam, model: ModelName.optional() }),
    result: ProviderTestResultSchema,
    exposure: 'renderer',
  }),
  'engine.providers.roles.get': defineMethod('engine.providers.roles.get', {
    params: z.strictObject({}),
    result: RoleBindingsSchema,
    exposure: 'renderer',
  }),
  /** Sets both roles; a role on a cloud profile or model needs the consent first. */
  'engine.providers.roles.set': defineMethod('engine.providers.roles.set', {
    params: z.strictObject({
      planner: RoleBindingSchema.nullable(),
      analyzer: RoleBindingSchema.nullable(),
    }),
    result: RoleBindingsSchema,
    exposure: 'renderer',
  }),
  'engine.providers.consent.status': defineMethod('engine.providers.consent.status', {
    params: OriginRef,
    result: CloudConsentStatusSchema,
    exposure: 'renderer',
  }),
  /** Records the consent for exactly this https origin (SPEC §4.8). */
  'engine.providers.consent.grant': defineMethod('engine.providers.consent.grant', {
    params: OriginRef,
    result: CloudConsentStatusSchema,
    exposure: 'renderer',
  }),
  /** Stops all use of the origin. */
  'engine.providers.consent.revoke': defineMethod('engine.providers.consent.revoke', {
    params: OriginRef,
    result: CloudConsentStatusSchema,
    exposure: 'renderer',
  }),
  /** `[Recalibrate]`: measures the model now (one completion, after consent for cloud). */
  'engine.providers.recalibrate': defineMethod('engine.providers.recalibrate', {
    params: ProfileModelRef,
    result: CalibrationEstimateSchema,
    exposure: 'renderer',
  }),
  /** The fresh cached calibration on this machine, or `null`; sends no request. */
  'engine.providers.calibration.get': defineMethod('engine.providers.calibration.get', {
    params: ProfileModelRef,
    result: CalibrationEstimateSchema.nullable(),
    exposure: 'renderer',
  }),
  /** Whether test credentials are stored; the credentials themselves never come back. */
  'engine.auth.credentials.get': defineMethod('engine.auth.credentials.get', {
    params: z.strictObject({}),
    result: TestCredentialsStatusSchema,
    exposure: 'renderer',
  }),
  'engine.auth.credentials.set': defineMethod('engine.auth.credentials.set', {
    params: z.strictObject({
      username: z.string().trim().min(1).max(320),
      password: z.string().min(1).max(1024),
    }),
    result: TestCredentialsStatusSchema,
    exposure: 'renderer',
  }),
  'engine.auth.credentials.clear': defineMethod('engine.auth.credentials.clear', {
    params: z.strictObject({}),
    result: TestCredentialsStatusSchema,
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
