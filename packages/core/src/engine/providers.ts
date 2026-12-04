// Provider management for front ends (SPEC §3.5, §4.8, §10): the `engine.providers.*` methods.
// Everything goes through ProviderProfileStore, ProviderKeyVault, CloudConsentStore and a
// ProviderGate per request, so nothing reaches a cloud origin before its consent (model listing,
// connection test and calibration included), a key is attached only to the origin it is bound to,
// and an origin change clears the key binding. Keys are never part of a result or an error text.
// Adapters are built by the gate itself, Ollama classifications persist in `settings`, and a
// Settings recalibration may send one inference request at most.
import type {
  CalibrationEstimate,
  CloudConsentStatus,
  LlmRole,
  ProviderModelInfo,
  ProviderProfileDraft,
  ProviderProfileInfo,
  ProviderTestResult,
  RoleBindings,
  RunMode,
} from '@verdict/shared';
import {
  calibratedMaxTests,
  type CalibrationCache,
  type CalibrationRecord,
  Calibrator,
} from '../ai/calibrator.js';
import { LlmCallBudget } from '../ai/budget.js';
import { CapabilityTable } from '../ai/capabilities.js';
import { CloudConsentStore, parseConsentOrigin } from '../ai/consent.js';
import {
  classifyEndpoint,
  createProviderHttpClient,
  DynamicSecretSet,
  type GateHttpClient,
  type ModelClassStore,
  ProfileError,
  type ProviderEndpoint,
  ProviderGate,
  ProviderKeyVault,
  type ProviderProfile,
  ProviderProfileStore,
  ProviderRefusedError,
  SettingsModelClassStore,
  type SettingsStore,
} from '../ai/profiles/index.js';
import type { AIProvider } from '../ai/provider.js';
import { normaliseOrigin } from '../network/origin-set.js';
import { BUDGETS } from '../orchestrator/budgets.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { createRedactor, type Redactor } from '../security/redactor.js';

/** `settings` key of the per-profile default model (not part of the profile record). */
export const DEFAULT_MODELS_SETTINGS_KEY = 'ai.profileDefaultModels';

/**
 * Generate sub-budget per mode, in seconds, for the calibrated estimate. Quick is SPEC §3.1
 * (60 s); Standard and Deep scale with their total deadline (3x, 9x).
 */
export const GENERATE_BUDGET_SEC: Readonly<Record<RunMode, number>> = {
  quick: 60,
  standard: 180,
  deep: 540,
};

const RUN_MODES: readonly RunMode[] = ['quick', 'standard', 'deep'];

/**
 * Inference requests one `[Recalibrate]` may send: the calibration completion only. A rejected
 * request option is learned by the capability table but not retried, so the next press uses it.
 */
export const RECALIBRATION_CALLS = 1;

const noTransport: GateHttpClient = {
  request: () => Promise.reject(new Error('no transport')),
  stream: () => Promise.reject(new Error('no transport')),
};

/** Builds the HTTP client for one provider endpoint (tests inject a recording fake). */
export type ProviderTransportFactory = (endpoint: ProviderEndpoint) => GateHttpClient;

export interface ProviderServiceOptions {
  readonly settings: SettingsStore;
  /** Resolved once, on first use (the OS keyring is loaded lazily). */
  readonly secrets: () => Promise<SecretStore>;
  readonly calibrationCache: CalibrationCache;
  /** Receives every key as soon as it is loaded; the redactor masks these literally. */
  readonly secretSink?: DynamicSecretSet;
  readonly transport?: ProviderTransportFactory;
  readonly capabilities?: CapabilityTable;
  /** Where Ollama models run; default: persisted in `settings`. */
  readonly modelClasses?: ModelClassStore;
  readonly machineId?: string;
  /** Wall clock (consents, calibration). */
  readonly now?: () => number;
  /** Monotonic clock in ms (latency, throughput). */
  readonly monotonic?: () => number;
  /** Model listing and connection test, whole request. Default 15 s. */
  readonly listTimeoutMs?: number;
  /** Calibration completion deadline. Default 120 s. */
  readonly calibrationDeadlineMs?: number;
  /** Calibration idle timeout. Default 30 s. */
  readonly idleTimeoutMs?: number;
  /** Id source for custom profiles (tests). */
  readonly newId?: () => string;
}

interface Stores {
  readonly secrets: SecretStore;
  readonly profiles: ProviderProfileStore;
  readonly vault: ProviderKeyVault;
}

/** The WHATWG form (`https://host`, default port omitted) of a canonical origin. */
export function displayOrigin(origin: string): string {
  return URL.canParse(origin) ? new URL(origin).origin : origin.trim();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ProviderService {
  readonly secretSink: DynamicSecretSet;
  readonly consents: CloudConsentStore;
  readonly calibrator: Calibrator;
  readonly #options: ProviderServiceOptions;
  readonly #transport: ProviderTransportFactory;
  readonly #capabilities: CapabilityTable;
  readonly #monotonic: () => number;
  readonly #modelClasses: ModelClassStore;
  #stores: Promise<Stores> | undefined;

  constructor(options: ProviderServiceOptions) {
    this.#options = options;
    this.secretSink = options.secretSink ?? new DynamicSecretSet();
    this.consents = new CloudConsentStore(options.settings, options.now);
    this.#transport = options.transport ?? ((endpoint) => createProviderHttpClient(endpoint));
    this.#capabilities = options.capabilities ?? new CapabilityTable();
    this.#monotonic = options.monotonic ?? (() => performance.now());
    // Shared with runs (same `settings` key). An id that carries a loaded secret is never stored.
    const classes = options.modelClasses ?? new SettingsModelClassStore(options.settings);
    this.#modelClasses = {
      get: (profileId, origin, model) => classes.get(profileId, origin, model),
      set: (profileId, origin, model, cloudBacked) => {
        if (this.#safeId(model)) classes.set(profileId, origin, model, cloudBacked);
      },
    };
    this.calibrator = new Calibrator({
      cache: options.calibrationCache,
      ...(options.machineId === undefined ? {} : { machineId: options.machineId }),
      ...(options.now === undefined ? {} : { now: options.now }),
      monotonic: this.#monotonic,
    });
  }

  // ---- profiles and keys ------------------------------------------------------------------

  async list(): Promise<ProviderProfileInfo[]> {
    const { profiles } = await this.#getStores();
    return Promise.all(profiles.list().map((profile) => this.#view(profile)));
  }

  /** Adds a custom profile (no `id`) or edits one; the adapter of a profile never changes. */
  async save(draft: ProviderProfileDraft): Promise<ProviderProfileInfo> {
    const { profiles } = await this.#getStores();
    let saved: ProviderProfile;
    const baseUrl = normaliseBaseUrl(draft.baseUrl);
    if (draft.id === undefined) {
      saved = profiles.addCustom({ label: draft.label, adapter: draft.adapter, baseUrl });
    } else {
      const current = profiles.require(draft.id);
      if (current.adapter !== draft.adapter) {
        throw new ProfileError('invalid', 'The adapter of a profile cannot change');
      }
      // The store clears the key binding (and deletes the key) when the origin changes; model
      // classifications are kept per origin, so a new origin starts unclassified.
      saved = await profiles.update(draft.id, { label: draft.label, baseUrl });
    }
    if (draft.defaultModel !== undefined) this.#setDefaultModel(saved.id, draft.defaultModel);
    return this.#view(saved);
  }

  /**
   * Stores a key for the profile's current origin. `expectedOrigin` is the origin the key form
   * showed: when the profile has moved to another origin since, nothing is stored.
   */
  async setKey(
    profileId: string,
    key: string,
    expectedOrigin?: string,
  ): Promise<ProviderProfileInfo> {
    const { profiles, vault } = await this.#getStores();
    if (expectedOrigin !== undefined) {
      const current = originOf(profiles.require(profileId));
      if (current === null || canonicalOrigin(expectedOrigin) !== current) {
        throw new ProfileError(
          'invalid',
          'The endpoint changed; save it before entering a key for it',
        );
      }
    }
    await vault.store(profileId, key);
    return this.#view(profiles.require(profileId));
  }

  async removeKey(profileId: string): Promise<ProviderProfileInfo> {
    const { profiles, vault } = await this.#getStores();
    try {
      await vault.remove(profileId);
    } catch (error) {
      // The binding is cleared even when the keyring cannot delete the entry.
      if (profiles.require(profileId).apiKeyRef !== null) throw error;
    }
    return this.#view(profiles.require(profileId));
  }

  // ---- requests to the endpoint -----------------------------------------------------------

  /** The endpoint's model list. Refused, with no request sent, before a needed consent. */
  async models(profileId: string): Promise<ProviderModelInfo[]> {
    const profile = (await this.#getStores()).profiles.require(profileId);
    this.#assertConsented(profile, null);
    const provider = await this.#connect(profile);
    // The gate records where each listed Ollama model runs.
    const models = await this.#guard(() =>
      provider.listModels(AbortSignal.timeout(this.#options.listTimeoutMs ?? 15_000)),
    );
    return models
      .filter((model) => this.#safeId(model.id))
      .map((model) => ({ id: model.id, cloudBacked: model.cloudBacked }));
  }

  /** `[Test connection]`: lists models through the gate; before consent nothing is sent. */
  async test(profileId: string, model?: string): Promise<ProviderTestResult> {
    const profile = (await this.#getStores()).profiles.require(profileId);
    let missing: string | null;
    try {
      missing = this.#missingConsent(profile, null);
    } catch (error) {
      return { ok: false, message: this.#redact(errorText(error)) };
    }
    if (missing !== null) {
      return {
        ok: false,
        message: `Cloud provider consent is required for ${displayOrigin(missing)}.`,
      };
    }
    const started = this.#monotonic();
    try {
      const provider = await this.#connect(profile);
      const models = await provider.listModels(
        AbortSignal.timeout(this.#options.listTimeoutMs ?? 15_000),
      );
      return {
        ok: true,
        latencyMs: Math.max(0, Math.round(this.#monotonic() - started)),
        modelAvailable:
          model === undefined ||
          (this.#safeId(model) && models.some((entry) => entry.id === model)),
      };
    } catch (error) {
      return { ok: false, message: this.#redact(errorText(error)) };
    }
  }

  /** `[Recalibrate]`: one fixed completion on this model, after its consents. */
  async recalibrate(profileId: string, model: string): Promise<CalibrationEstimate> {
    const profile = (await this.#getStores()).profiles.require(profileId);
    this.#assertConsented(profile, model);
    // A Settings action, not a run: its own allowance covers the calibration completion only.
    const provider = await this.#connect(profile, new LlmCallBudget(RECALIBRATION_CALLS));
    const outcome = await this.calibrator.ensure({
      roles: { planner: { profileId, model }, analyzer: null },
      provider,
      signal: AbortSignal.timeout(this.#options.calibrationDeadlineMs ?? 120_000),
      deadlineMs: this.#options.calibrationDeadlineMs ?? 120_000,
      idleTimeoutMs: this.#options.idleTimeoutMs ?? 30_000,
      force: true,
    });
    if (outcome.status === 'measured' || outcome.status === 'cached') {
      return toEstimate(outcome.record);
    }
    const reason = outcome.status === 'failed' ? errorText(outcome.error) : 'no model';
    throw new Error(`Calibration failed: ${this.#redact(reason)}`);
  }

  /** The fresh cached calibration on this machine; sends nothing. */
  calibration(profileId: string, model: string): CalibrationEstimate | null {
    const record = this.calibrator.fresh({ profileId, model });
    return record === null ? null : toEstimate(record);
  }

  // ---- roles ------------------------------------------------------------------------------

  async roles(): Promise<RoleBindings> {
    const { profiles } = await this.#getStores();
    const roles = profiles.roles();
    return { planner: roles.planner, analyzer: roles.analyzer };
  }

  /**
   * Sets both roles. A changed role must name a model and, on a cloud profile or a cloud-backed
   * model, have its consents already; nothing is written when one of them is refused.
   */
  async setRoles(next: RoleBindings): Promise<RoleBindings> {
    const { profiles } = await this.#getStores();
    const current = profiles.roles();
    const roles: readonly LlmRole[] = ['planner', 'analyzer'];
    const changes: { role: LlmRole; binding: RoleBindings[LlmRole] }[] = [];
    for (const role of roles) {
      const wanted = next[role];
      const before = current[role];
      const binding = wanted === null ? null : { ...wanted, model: wanted.model.trim() };
      if (
        binding?.profileId === before?.profileId &&
        binding?.model === before?.model &&
        (binding === null) === (before === null)
      ) {
        continue;
      }
      if (binding !== null) {
        if (binding.model === '') {
          throw new ProfileError('invalid', `Choose a model for the ${role} role`);
        }
        this.#assertConsented(profiles.require(binding.profileId), binding.model);
      }
      changes.push({ role, binding });
    }
    for (const { role, binding } of changes) profiles.setRole(role, binding);
    return this.roles();
  }

  // ---- consents ---------------------------------------------------------------------------

  consentStatus(origin: string): CloudConsentStatus {
    let key: string;
    try {
      key = parseConsentOrigin(origin);
    } catch {
      return { origin: displayOrigin(origin), granted: false };
    }
    const record = this.consents.list().find((entry) => entry.origin === key);
    return record === undefined
      ? { origin: displayOrigin(key), granted: false }
      : { origin: displayOrigin(key), granted: true, grantedAt: record.grantedAt };
  }

  /** Records the consent for exactly this https origin. */
  grantConsent(origin: string): CloudConsentStatus {
    this.consents.grant(origin);
    return this.consentStatus(origin);
  }

  revokeConsent(origin: string): CloudConsentStatus {
    this.consents.revoke(origin);
    return this.consentStatus(origin);
  }

  // ---- internals --------------------------------------------------------------------------

  #getStores(): Promise<Stores> {
    this.#stores ??= this.#options.secrets().then((secrets) => {
      const profiles = new ProviderProfileStore(
        this.#options.settings,
        secrets,
        this.#options.newId,
      );
      return { secrets, profiles, vault: new ProviderKeyVault(profiles, secrets, this.secretSink) };
    });
    return this.#stores;
  }

  async #view(profile: ProviderProfile): Promise<ProviderProfileInfo> {
    const { secrets, vault } = await this.#getStores();
    const classified = classifyEndpoint(profile);
    let keyStored = false;
    try {
      keyStored = (await vault.status(profile.id)) === 'stored';
    } catch {
      // An unreadable keyring or a refused endpoint: no usable key.
    }
    const defaultModel = this.#defaultModels()[profile.id];
    return {
      id: profile.id,
      label: profile.label,
      adapter: profile.adapter,
      baseUrl: profile.baseUrl,
      locality: classified.ok ? classified.endpoint.locality : 'cloud',
      keyStored,
      builtIn: profile.builtIn,
      keyStorage: secrets.persistence,
      ...(defaultModel === undefined ? {} : { defaultModel }),
    };
  }

  /**
   * The first origin that still needs a consent before a request for `model`, or `null`. An
   * Ollama model counts as cloud-backed by its name or by a stored classification.
   */
  #missingConsent(profile: ProviderProfile, model: string | null): string | null {
    assertUsableBaseUrl(profile);
    const probe = ProviderGate.create({
      profile,
      consents: this.consents,
      transport: noTransport,
      modelClasses: this.#modelClasses,
    });
    return probe.missingConsents(model)[0] ?? null;
  }

  #assertConsented(profile: ProviderProfile, model: string | null): void {
    const missing = this.#missingConsent(profile, model);
    if (missing !== null) {
      throw new ProviderRefusedError(
        'consent_required',
        `Cloud provider consent is required for ${displayOrigin(missing)}`,
        missing,
      );
    }
  }

  /** The profile's adapter behind its gate, with the key bound to the current origin. */
  async #connect(profile: ProviderProfile, budget?: LlmCallBudget): Promise<AIProvider> {
    const { vault } = await this.#getStores();
    assertUsableBaseUrl(profile);
    const classified = classifyEndpoint(profile);
    if (!classified.ok) throw new ProviderRefusedError('endpoint_refused', classified.message);
    let apiKey = null;
    try {
      apiKey = await vault.resolve(profile.id);
    } catch {
      // An unreadable keyring: the request goes without a key and the server says so.
    }
    const gate = ProviderGate.create({
      profile,
      consents: this.consents,
      transport: this.#transport(classified.endpoint),
      apiKey,
      redactor: () => this.#redactor(),
      modelClasses: this.#modelClasses,
      ...(budget === undefined ? {} : { budget }),
    });
    return gate.createProvider({ capabilities: this.#capabilities });
  }

  /** Runs a request and rethrows its failure with keys masked. */
  async #guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ProviderRefusedError) throw error;
      throw new Error(this.#redact(errorText(error)), { cause: error });
    }
  }

  /** Masks every loaded key and test credential, plus the redactor's patterns. */
  #redactor(): Redactor {
    return createRedactor({ dynamicSecrets: [...this.secretSink.values()] });
  }

  #redact(text: string): string {
    return this.#redactor().redact(text);
  }

  /** A provider-reported model id that carries no loaded key, credential or secret pattern. */
  #safeId(id: string): boolean {
    return this.#redact(id) === id;
  }

  #defaultModels(): Record<string, string> {
    const raw = this.#options.settings.read(DEFAULT_MODELS_SETTINGS_KEY);
    const result: Record<string, string> = {};
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return result;
    for (const [id, model] of Object.entries(raw)) {
      if (typeof model === 'string' && model !== '') result[id] = model;
    }
    return result;
  }

  #setDefaultModel(profileId: string, model: string): void {
    const value = model.trim();
    const others = Object.entries(this.#defaultModels()).filter(([id]) => id !== profileId);
    const models = Object.fromEntries(value === '' ? others : [...others, [profileId, value]]);
    this.#options.settings.write(DEFAULT_MODELS_SETTINGS_KEY, models);
  }
}

/**
 * A provider base URL as stored: origin plus path prefix, no trailing slash. A query, a fragment
 * or credentials are refused: adapters append their routes as text, so a query would hide the
 * route from the gate's inference detection.
 */
export function normaliseBaseUrl(raw: string): string {
  const text = raw.trim();
  if (!URL.canParse(text)) throw new ProfileError('invalid', 'The base URL is not a valid URL');
  const url = new URL(text);
  if (baseUrlProblem(text, url) !== null) {
    throw new ProfileError(
      'invalid',
      'The base URL must not contain a query, fragment or credentials',
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function baseUrlProblem(text: string, url: URL): string | null {
  if (text.includes('?') || text.includes('#') || url.search !== '' || url.hash !== '') {
    return 'a query or fragment';
  }
  if (url.username !== '' || url.password !== '') return 'credentials';
  return null;
}

/** Refuses a stored profile whose base URL predates the check (nothing is sent to it). */
function assertUsableBaseUrl(profile: ProviderProfile): void {
  const text = profile.baseUrl.trim();
  const problem = URL.canParse(text) ? baseUrlProblem(text, new URL(text)) : 'an invalid URL';
  if (problem !== null) {
    throw new ProviderRefusedError(
      'endpoint_refused',
      `The base URL of "${profile.label}" has ${problem}; edit it in Settings`,
    );
  }
}

function canonicalOrigin(origin: string): string | null {
  try {
    return normaliseOrigin(origin.trim());
  } catch {
    return null;
  }
}

function originOf(profile: ProviderProfile): string | null {
  const classified = classifyEndpoint(profile);
  return classified.ok ? classified.endpoint.origin : null;
}

/** The calibrated generated-test estimate per mode (SPEC §3.5). */
export function toEstimate(record: CalibrationRecord): CalibrationEstimate {
  const estimatedTests: Partial<Record<RunMode, number>> = {};
  for (const mode of RUN_MODES) {
    estimatedTests[mode] = calibratedMaxTests({
      generateBudgetSec: GENERATE_BUDGET_SEC[mode],
      tokensPerSec: record.tokensPerSec,
      maxTests: BUDGETS[mode].maxTests,
    }).maxTests;
  }
  return {
    tokensPerSec: record.tokensPerSec,
    estimatedTests,
    measuredAt: Math.round(record.measuredAt),
    estimated: record.estimated,
  };
}
