// The LLM stage the orchestrator drives (SPEC §3.5, §4.8): it resolves the planner and analyzer
// roles to their profiles and models, loads API keys (each joins the redactor's dynamic set at
// once), refuses a role whose cloud origin has no consent before anything is sent, and builds one
// ProviderGate per role over the run's LlmCallBudget, so every inference request (calibration,
// fallback and parse retries included) is debited exactly once, by the gate. It is injected like
// the other stages; without it a run is LLM-free (Phase 1 behaviour).
import type { LlmRoleUsage } from '@verdict/shared';
import type { LlmCallBudget } from '../ai/budget.js';
import { Calibrator, DbCalibrationCache } from '../ai/calibrator.js';
import { CapabilityTable, type GenerationOverlap } from '../ai/capabilities.js';
import { CloudConsentStore, type CloudConsentCheck } from '../ai/consent.js';
import type { LlmTarget } from '../ai/planner.js';
import {
  createProviderHttpClient,
  ProviderGate,
  type GateHttpClient,
} from '../ai/profiles/gate.js';
import { ProviderKeyVault, type KeyEnvironment, type ResolvedApiKey } from '../ai/profiles/keys.js';
import { classifyEndpoint, type ProviderEndpoint } from '../ai/profiles/locality.js';
import { SettingsModelClassStore, type ModelClassStore } from '../ai/profiles/model-classes.js';
import { ProviderProfileStore } from '../ai/profiles/profile-store.js';
import { DbSettingsStore } from '../ai/profiles/settings-store.js';
import type { ProviderProfile, RoleAssignments, RoleSelection } from '../ai/profiles/types.js';
import type { AIProvider, LlmRole } from '../ai/provider.js';
import type { DatabaseService } from '../db/database.js';
import { InMemorySecretStore, type SecretStore } from '../secrets/secret-store.js';
import type { Redactor } from '../security/redactor.js';

/** One role bound to a gated provider for this run. */
export interface LlmBinding {
  readonly role: LlmRole;
  readonly usage: LlmRoleUsage;
  readonly profile: ProviderProfile;
  readonly target: LlmTarget;
  readonly provider: AIProvider;
  /** Whether execution can overlap generation with this profile and model (capability table). */
  readonly overlap: GenerationOverlap;
}

export type LlmSession =
  | {
      readonly status: 'disabled';
      readonly roles: readonly LlmRoleUsage[];
      readonly message: string | null;
    }
  | {
      readonly status: 'unavailable';
      readonly roles: readonly LlmRoleUsage[];
      readonly message: string;
    }
  | {
      readonly status: 'ready';
      readonly roles: readonly LlmRoleUsage[];
      readonly planner: LlmBinding;
      /** Null when no analyzer is configured or it cannot be used (see `warnings`). */
      readonly analyzer: LlmBinding | null;
      readonly warnings: readonly string[];
    };

export interface LlmOpenInput {
  /** The run's single counter (SPEC §3.2); every gate debits it. */
  readonly budget: LlmCallBudget;
  /** Receives each API key as soon as it is loaded, before any request can carry it. */
  readonly onSecret: (secret: string) => void;
  /** The run's current redactor; the gate applies it to every outgoing prompt once more. */
  readonly redactor?: () => Redactor;
}

export interface LlmStage {
  /** Resolves the roles for one run. Never throws; problems come back as `unavailable`. */
  open(input: LlmOpenInput): Promise<LlmSession>;
  /** Cloud origins the configured roles still need a consent for. Sends nothing. */
  missingConsents(): readonly string[];
  readonly calibrator: Calibrator;
}

/** The profile lookups the stage needs; `ProviderProfileStore` satisfies it. */
export interface LlmProfileSource {
  get(id: string): ProviderProfile | undefined;
  roles(): RoleAssignments;
}

export interface LlmStageOptions {
  readonly profiles: LlmProfileSource;
  /** The consents the run may rely on: the stored ones, or the CLI's own grants. */
  readonly consents: CloudConsentCheck;
  /** The key bound to the profile's current origin, or null (keyring, or the CLI's env var). */
  readonly resolveKey: (profile: ProviderProfile) => Promise<ResolvedApiKey | null>;
  /** Per-role overrides of the stored roles (CLI `--planner`, `--analyzer`). */
  readonly roles?: Partial<RoleAssignments>;
  readonly calibrator: Calibrator;
  /** Shared per profile and model; learned fallbacks persist across runs of one process. */
  readonly capabilities?: CapabilityTable;
  /** The HTTP client for a profile's endpoint; default `createProviderHttpClient`. */
  readonly transport?: (endpoint: ProviderEndpoint, profile: ProviderProfile) => GateHttpClient;
  /** How the front end grants a missing consent, appended to the refusal message. */
  readonly consentHint?: (origin: string) => string;
  /** Where Ollama models run (persisted by the desktop app); default: in memory. */
  readonly modelClasses?: ModelClassStore;
}

const ROLES: readonly LlmRole[] = ['planner', 'analyzer'];

type RoleResolution =
  | { readonly ok: true; readonly binding: LlmBinding }
  | { readonly ok: false; readonly usage: LlmRoleUsage | null; readonly message: string };

const noTransport: GateHttpClient = {
  request: () => Promise.reject(new Error('no transport')),
  stream: () => Promise.reject(new Error('no transport')),
};

export function createLlmStage(options: LlmStageOptions): LlmStage {
  const capabilities = options.capabilities ?? new CapabilityTable();
  const transportFor =
    options.transport ?? ((endpoint: ProviderEndpoint) => createProviderHttpClient(endpoint));
  const hint = options.consentHint ?? (() => 'allow it in Settings');

  const roles = (): RoleAssignments => {
    const stored = options.profiles.roles();
    return {
      planner: options.roles?.planner !== undefined ? options.roles.planner : stored.planner,
      analyzer: options.roles?.analyzer !== undefined ? options.roles.analyzer : stored.analyzer,
    };
  };

  const usageOf = (
    role: LlmRole,
    profile: ProviderProfile,
    gate: ProviderGate,
    model: string,
  ): LlmRoleUsage => {
    const destination = gate.destination(model);
    return {
      role,
      profileId: profile.id,
      profileLabel: profile.label,
      model,
      locality: destination.locality,
      cloud: destination.badge,
    };
  };

  const resolve = async (
    role: LlmRole,
    selection: RoleSelection,
    input: LlmOpenInput,
  ): Promise<RoleResolution> => {
    const profile = options.profiles.get(selection.profileId);
    if (profile === undefined) {
      return {
        ok: false,
        usage: null,
        message: `the ${role} profile "${selection.profileId}" does not exist`,
      };
    }
    const endpoint = classifyEndpoint(profile);
    if (!endpoint.ok) {
      return {
        ok: false,
        usage: null,
        message: `the ${role} profile "${profile.label}" is refused: ${endpoint.message}`,
      };
    }
    // Consent first: before consent, not even the key is looked up for a cloud origin.
    const probe = ProviderGate.create({
      profile,
      consents: options.consents,
      transport: noTransport,
      ...(options.modelClasses === undefined ? {} : { modelClasses: options.modelClasses }),
    });
    const usage = usageOf(role, profile, probe, selection.model);
    const missing = probe.missingConsents(selection.model)[0];
    if (missing !== undefined) {
      return {
        ok: false,
        usage,
        message: `cloud provider consent is required for ${missing} (${role} "${profile.label}"); ${hint(missing)}`,
      };
    }
    let apiKey: ResolvedApiKey | null;
    try {
      apiKey = await options.resolveKey(profile);
    } catch (error) {
      return {
        ok: false,
        usage,
        message: `the API key of "${profile.label}" could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (apiKey !== null) input.onSecret(apiKey.key);
    if (apiKey === null && endpoint.endpoint.locality === 'cloud') {
      const env = profile.apiKeyEnv?.name;
      return {
        ok: false,
        usage,
        message: `no API key is stored for "${profile.label}" (${endpoint.endpoint.origin}); add one in Settings${env === undefined ? '' : ` or set ${env}`}`,
      };
    }
    const gate = ProviderGate.create({
      profile,
      consents: options.consents,
      transport: transportFor(endpoint.endpoint, profile),
      apiKey,
      budget: input.budget,
      ...(input.redactor === undefined ? {} : { redactor: input.redactor }),
      ...(options.modelClasses === undefined ? {} : { modelClasses: options.modelClasses }),
    });
    const provider = gate.createProvider({ capabilities });
    const capabilityRef = { id: profile.id, kind: profile.kind };
    return {
      ok: true,
      binding: {
        role,
        usage,
        profile,
        target: { provider, profileId: profile.id, model: selection.model },
        provider,
        overlap: capabilities.generationMode(capabilityRef, selection.model),
      },
    };
  };

  return {
    calibrator: options.calibrator,

    missingConsents() {
      const missing = new Set<string>();
      const assigned = roles();
      for (const role of ROLES) {
        const selection = assigned[role];
        if (selection === null) continue;
        const profile = options.profiles.get(selection.profileId);
        if (profile === undefined || !classifyEndpoint(profile).ok) continue;
        const gate = ProviderGate.create({
          profile,
          consents: options.consents,
          transport: noTransport,
          ...(options.modelClasses === undefined ? {} : { modelClasses: options.modelClasses }),
        });
        for (const origin of gate.missingConsents(selection.model)) missing.add(origin);
      }
      return [...missing];
    },

    async open(input) {
      const assigned = roles();
      const planner = assigned.planner;
      const usages: LlmRoleUsage[] = [];
      let plannerResult: RoleResolution | null = null;
      let analyzer: LlmBinding | null = null;
      const warnings: string[] = [];
      for (const role of ROLES) {
        const selection = assigned[role];
        if (selection === null) continue;
        const result = await resolve(role, selection, input);
        const usage = result.ok ? result.binding.usage : result.usage;
        if (usage !== null) usages.push(usage);
        if (role === 'planner') plannerResult = result;
        else if (result.ok) analyzer = result.binding;
        else warnings.push(`analyzer not available: ${result.message}`);
      }
      if (planner === null || plannerResult === null) {
        return { status: 'disabled', roles: usages, message: 'no planner model is configured' };
      }
      if (!plannerResult.ok) {
        return { status: 'unavailable', roles: usages, message: plannerResult.message };
      }
      return {
        status: 'ready',
        roles: usages,
        planner: plannerResult.binding,
        analyzer,
        warnings,
      };
    },
  };
}

export interface StoredLlmStageOptions {
  readonly db: DatabaseService;
  /** Opens the keyring; called on the first key lookup only, so LLM-free runs never touch it. */
  readonly secrets: () => Promise<SecretStore>;
  /**
   * Replaces the stored consents. The CLI passes only what its own invocation granted
   * (`--allow-cloud-provider` and TTY answers): a consent stored by the desktop app never lets a
   * headless run send project data or read a key.
   */
  readonly consents?: CloudConsentCheck;
  /** Where a profile's key variable is read from (the CLI); keyring only when omitted. */
  readonly env?: KeyEnvironment;
  /** Per-role overrides of the stored roles. */
  readonly roles?: Partial<RoleAssignments>;
  readonly capabilities?: CapabilityTable;
  readonly consentHint?: (origin: string) => string;
}

/**
 * The LLM stage over what the desktop app stores: profiles and roles in `settings`, consents in
 * `settings`, keys in the OS keyring (or the profile's environment variable for the CLI), and the
 * calibration cache in its table. Front ends pass this as `RunStages.llm`.
 */
export function createStoredLlmStage(options: StoredLlmStageOptions): LlmStage {
  const settings = new DbSettingsStore(options.db);
  // Profiles and roles need no keyring; keys are read through the vault below.
  const profiles = new ProviderProfileStore(settings, new InMemorySecretStore());
  let secrets: Promise<SecretStore> | undefined;
  const keyring = (): Promise<SecretStore> => (secrets ??= options.secrets());
  const stored = new CloudConsentStore(settings);
  return createLlmStage({
    profiles,
    consents: options.consents ?? stored,
    resolveKey: async (profile) => {
      // The stage hands every key it resolves to the run's redactor itself.
      const vault = new ProviderKeyVault(profiles, await keyring(), { add: () => undefined });
      return await vault.resolve(profile.id, options.env === undefined ? {} : { env: options.env });
    },
    calibrator: new Calibrator({ cache: new DbCalibrationCache(options.db) }),
    modelClasses: new SettingsModelClassStore(settings),
    ...(options.roles === undefined ? {} : { roles: options.roles }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ...(options.consentHint === undefined ? {} : { consentHint: options.consentHint }),
  });
}
