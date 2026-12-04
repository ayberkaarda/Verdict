import { useStore } from 'zustand';
import { type StoreApi, createStore } from 'zustand/vanilla';
import { consentOriginFor, hasConsent, originOf } from '../ui/providers';
import { requiredConsentOrigins, resolveModel } from './provider-consent';
import { EngineCallError } from './client';
import {
  type CalibrationResult,
  type ConnectionTestResult,
  type ConsentStatus,
  LLM_ROLES,
  type LlmRole,
  OLLAMA_CLOUD_ORIGIN,
  type ProfileDraft,
  type ProviderModel,
  type ProviderProfile,
  type RoleBindings,
} from './provider-types';
import type { ProvidersBackend } from './providers-backend';

export type Loadable<T> =
  { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; message: string };

/** What happens after the user allows a cloud origin. */
export type PendingAction =
  | { kind: 'assign'; role: LlmRole; profileId: string; model?: string | undefined }
  | { kind: 'models'; profileId: string }
  | { kind: 'test'; profileId: string }
  | { kind: 'recalibrate'; profileId: string; model: string };

export interface ConsentPrompt {
  origin: string;
  profileId: string;
  /** The role the consent is asked for, when a role picked the profile. */
  role?: LlmRole | undefined;
  /** `ask`: before first use; `review`: an existing consent, opened from Settings. */
  mode: 'ask' | 'review';
  /** A cloud-backed model on a local Ollama server: the destination is Ollama's cloud. */
  viaOllamaCloud: boolean;
  then?: PendingAction | undefined;
}

export interface ProvidersState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  profiles: ProviderProfile[];
  roles: RoleBindings;
  /** Consent per exact origin. */
  consents: Record<string, ConsentStatus>;
  models: Record<string, Loadable<ProviderModel[]>>;
  tests: Record<string, Loadable<ConnectionTestResult> & { at?: number }>;
  /** Keyed by `profileId␟model`. */
  calibrations: Record<string, Loadable<CalibrationResult | null>>;
  /** Last failed action per profile (key save, save, role change), shown in its editor. */
  notices: Record<string, string>;
  consentPrompt: ConsentPrompt | null;
  /** Whether a consent grant is in flight. */
  granting: boolean;
  selectedProfileId: string | null;

  load: () => Promise<void>;
  select: (profileId: string | null) => void;
  /** Whether requests for this profile (and model) may be sent now. */
  mayContact: (profileId: string, model?: string) => boolean;
  loadModels: (profileId: string) => Promise<void>;
  assignRole: (role: LlmRole, profileId: string | null, model?: string) => Promise<void>;
  testConnection: (profileId: string) => Promise<void>;
  recalibrate: (profileId: string, model: string) => Promise<void>;
  /** `origin`: the endpoint origin the key form showed; the engine refuses a stale one. */
  setKey: (profileId: string, key: string, origin?: string) => Promise<boolean>;
  removeKey: (profileId: string) => Promise<void>;
  saveProfile: (draft: ProfileDraft) => Promise<ProviderProfile | null>;
  setDefaultModel: (profileId: string, model: string) => Promise<void>;
  /**
   * Opens the consent dialog for a profile's origin: `review` when a consent is stored, `ask`
   * otherwise. `origin` picks another origin the profile uses (Ollama's cloud).
   */
  reviewConsent: (profileId: string, origin?: string) => void;
  grantConsent: () => Promise<void>;
  revokeConsent: (origin: string) => Promise<void>;
  closeConsent: () => void;
}

export function calibrationKey(profileId: string, model: string): string {
  return `${profileId}␟${model}`;
}

function message(error: unknown): string {
  if (error instanceof EngineCallError) {
    return error.failure.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

function without<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  const drop = new Set(keys);
  return Object.fromEntries(Object.entries(record).filter(([key]) => !drop.has(key)));
}

/**
 * Provider settings for the renderer. Every request that may reach a cloud origin goes through
 * `mayContact` first: without a stored consent for the exact origin the store opens the consent
 * prompt instead and runs the action only after the user allowed it (SPEC §4.8).
 */
export function createProvidersStore(backend: ProvidersBackend): StoreApi<ProvidersState> {
  const store = createStore<ProvidersState>()((set, get) => {
    const profile = (id: string) => get().profiles.find((entry) => entry.id === id);
    /** The model as listed or, when the list lacks it, as classified by its name. */
    const modelInfo = (profileId: string, model: string | undefined) => {
      const entry = profile(profileId);
      if (entry === undefined) {
        return undefined;
      }
      const models = get().models[profileId];
      return resolveModel(entry, models?.status === 'ready' ? models.value : undefined, model);
    };
    const replaceProfile = (next: ProviderProfile) => {
      set((state) => ({
        profiles: state.profiles.some((entry) => entry.id === next.id)
          ? state.profiles.map((entry) => (entry.id === next.id ? next : entry))
          : [...state.profiles, next],
      }));
    };
    const notice = (profileId: string, text: string | null) => {
      set((state) => ({
        notices:
          text === null
            ? without(state.notices, [profileId])
            : { ...state.notices, [profileId]: text },
      }));
    };
    const ask = (prompt: Omit<ConsentPrompt, 'mode' | 'viaOllamaCloud'>) => {
      set({
        consentPrompt: {
          ...prompt,
          mode: 'ask',
          viaOllamaCloud:
            prompt.origin === OLLAMA_CLOUD_ORIGIN &&
            profile(prompt.profileId)?.locality !== 'cloud',
        },
      });
    };
    /** Consent origin still missing for this profile and model, `null` when none is. */
    const missingConsent = (profileId: string, model?: string): string | null => {
      const entry = profile(profileId);
      if (entry === undefined) {
        return null;
      }
      const consents = get().consents;
      return (
        requiredConsentOrigins(entry, modelInfo(profileId, model)).find(
          (origin) => !hasConsent(consents, origin),
        ) ?? null
      );
    };

    const fetchModels = async (profileId: string): Promise<ProviderModel[] | null> => {
      if (missingConsent(profileId) !== null) {
        return null;
      }
      set((state) => ({ models: { ...state.models, [profileId]: { status: 'loading' } } }));
      try {
        const list = await backend.models(profileId);
        set((state) => ({
          models: { ...state.models, [profileId]: { status: 'ready', value: list } },
        }));
        return list;
      } catch (error) {
        set((state) => ({
          models: { ...state.models, [profileId]: { status: 'error', message: message(error) } },
        }));
        return null;
      }
    };

    const fetchCalibration = async (profileId: string, model: string) => {
      if (missingConsent(profileId, model) !== null || model === '') {
        return;
      }
      const key = calibrationKey(profileId, model);
      if (get().calibrations[key]?.status === 'ready') {
        return;
      }
      try {
        const value = await backend.calibration(profileId, model);
        set((state) => ({
          calibrations: { ...state.calibrations, [key]: { status: 'ready', value } },
        }));
      } catch {
        // No cached calibration: the estimate appears after Recalibrate.
      }
    };

    const runTest = async (profileId: string) => {
      const entry = profile(profileId);
      if (entry === undefined || missingConsent(profileId) !== null) {
        return;
      }
      const role = LLM_ROLES.find((name) => get().roles[name]?.profileId === profileId);
      const model =
        (role === undefined ? undefined : get().roles[role]?.model) ?? entry.defaultModel ?? null;
      set((state) => ({ tests: { ...state.tests, [profileId]: { status: 'loading' } } }));
      try {
        const result = await backend.test(profileId, model === '' ? null : model);
        set((state) => ({
          tests: {
            ...state.tests,
            [profileId]: { status: 'ready', value: result, at: Date.now() },
          },
        }));
      } catch (error) {
        set((state) => ({
          tests: {
            ...state.tests,
            [profileId]: {
              status: 'ready',
              value: { ok: false, message: message(error) },
              at: Date.now(),
            },
          },
        }));
      }
    };

    const runRecalibrate = async (profileId: string, model: string) => {
      const key = calibrationKey(profileId, model);
      set((state) => ({ calibrations: { ...state.calibrations, [key]: { status: 'loading' } } }));
      try {
        const value = await backend.recalibrate(profileId, model);
        set((state) => ({
          calibrations: { ...state.calibrations, [key]: { status: 'ready', value } },
        }));
      } catch (error) {
        set((state) => ({
          calibrations: {
            ...state.calibrations,
            [key]: { status: 'error', message: message(error) },
          },
        }));
      }
    };

    const writeRoles = async (roles: RoleBindings, profileId: string) => {
      try {
        const saved = await backend.setRoles(roles);
        set({ roles: saved });
        notice(profileId, null);
        for (const binding of [saved.planner, saved.analyzer]) {
          if (binding !== null) {
            await fetchCalibration(binding.profileId, binding.model);
          }
        }
      } catch (error) {
        notice(profileId, message(error));
      }
    };

    const assign = async (role: LlmRole, profileId: string, model?: string) => {
      const entry = profile(profileId);
      if (entry === undefined) {
        return;
      }
      let models = get().models[profileId];
      if (models?.status !== 'ready') {
        await fetchModels(profileId);
        models = get().models[profileId];
      }
      const list = models?.status === 'ready' ? models.value : [];
      const chosen =
        model ??
        (entry.defaultModel !== undefined && list.some((item) => item.id === entry.defaultModel)
          ? entry.defaultModel
          : (list.find((item) => !item.cloudBacked)?.id ??
            list[0]?.id ??
            entry.defaultModel ??
            ''));
      // A cloud-backed model on a local server needs its own consent.
      const origin = missingConsent(profileId, chosen);
      if (origin !== null) {
        ask({ origin, profileId, role, then: { kind: 'assign', role, profileId, model: chosen } });
        return;
      }
      await writeRoles({ ...get().roles, [role]: { profileId, model: chosen } }, profileId);
    };

    const run = async (action: PendingAction) => {
      switch (action.kind) {
        case 'assign':
          await assign(action.role, action.profileId, action.model);
          return;
        case 'models':
          await fetchModels(action.profileId);
          return;
        case 'test':
          await runTest(action.profileId);
          return;
        case 'recalibrate':
          await runRecalibrate(action.profileId, action.model);
          return;
      }
    };

    /** Runs `action` now, or asks for consent first when its origin has none. */
    const gated = async (action: PendingAction, role?: LlmRole) => {
      const model =
        action.kind === 'assign' || action.kind === 'recalibrate' ? action.model : undefined;
      const origin = missingConsent(action.profileId, model);
      if (origin !== null) {
        ask({ origin, profileId: action.profileId, role, then: action });
        return;
      }
      await run(action);
    };

    return {
      status: 'idle',
      error: null,
      profiles: [],
      roles: { planner: null, analyzer: null },
      consents: {},
      models: {},
      tests: {},
      calibrations: {},
      notices: {},
      consentPrompt: null,
      granting: false,
      selectedProfileId: null,

      async load() {
        set({ status: 'loading', error: null });
        try {
          const [profiles, roles] = await Promise.all([backend.list(), backend.getRoles()]);
          const origins = new Set<string>();
          for (const entry of profiles) {
            const origin = entry.locality === 'cloud' ? originOf(entry.baseUrl) : null;
            if (origin !== null) {
              origins.add(origin);
            }
            if (entry.adapter === 'ollama') {
              origins.add(OLLAMA_CLOUD_ORIGIN);
            }
          }
          const consents = await Promise.all(
            [...origins].map((origin) =>
              backend
                .consentStatus(origin)
                .catch((): ConsentStatus => ({ origin, granted: false })),
            ),
          );
          set((state) => ({
            status: 'ready',
            profiles,
            roles,
            consents: Object.fromEntries(consents.map((consent) => [consent.origin, consent])),
            selectedProfileId:
              state.selectedProfileId ??
              roles.analyzer?.profileId ??
              roles.planner?.profileId ??
              profiles[0]?.id ??
              null,
          }));
        } catch (error) {
          set({ status: 'error', error: message(error) });
          return;
        }
        // Loopback endpoints are checked at once; cloud ones only on request.
        const local = get().profiles.filter(
          (entry) => entry.locality !== 'cloud' && entry.baseUrl !== '',
        );
        const bound = LLM_ROLES.map((role) => get().roles[role]?.profileId).filter(
          (id): id is string => id !== undefined,
        );
        await Promise.all([
          ...local.map((entry) => runTest(entry.id)),
          ...[...new Set(bound)].map((id) => fetchModels(id)),
        ]);
        await Promise.all(
          LLM_ROLES.map((role) => {
            const binding = get().roles[role];
            return binding === null
              ? Promise.resolve()
              : fetchCalibration(binding.profileId, binding.model);
          }),
        );
      },

      select(profileId) {
        set({ selectedProfileId: profileId });
        if (profileId === null) {
          return;
        }
        if (get().models[profileId] === undefined) {
          void fetchModels(profileId);
        }
        const entry = profile(profileId);
        const model =
          LLM_ROLES.map((role) => get().roles[role]).find(
            (binding) => binding?.profileId === profileId,
          )?.model ?? entry?.defaultModel;
        if (model !== undefined) {
          void fetchCalibration(profileId, model);
        }
      },

      mayContact(profileId, model) {
        return missingConsent(profileId, model) === null;
      },

      async loadModels(profileId) {
        await gated({ kind: 'models', profileId });
      },

      async assignRole(role, profileId, model) {
        if (profileId === null) {
          await writeRoles({ ...get().roles, [role]: null }, get().roles[role]?.profileId ?? '');
          return;
        }
        await gated({ kind: 'assign', role, profileId, model }, role);
      },

      async testConnection(profileId) {
        await gated({ kind: 'test', profileId });
      },

      async recalibrate(profileId, model) {
        await gated({ kind: 'recalibrate', profileId, model });
      },

      async setKey(profileId, key, origin) {
        try {
          replaceProfile(await backend.setKey(profileId, key, origin));
          notice(profileId, null);
          set((state) => ({ tests: without(state.tests, [profileId]) }));
          return true;
        } catch (error) {
          notice(profileId, message(error));
          return false;
        }
      },

      async removeKey(profileId) {
        try {
          replaceProfile(await backend.removeKey(profileId));
          notice(profileId, null);
          set((state) => ({ tests: without(state.tests, [profileId]) }));
        } catch (error) {
          notice(profileId, message(error));
        }
      },

      async saveProfile(draft) {
        const before = draft.id === undefined ? undefined : profile(draft.id);
        try {
          const saved = await backend.save(draft);
          replaceProfile(saved);
          notice(saved.id, null);
          if (before !== undefined && originOf(before.baseUrl) !== originOf(saved.baseUrl)) {
            // Another origin: what was learned about the old one no longer applies.
            set((state) => ({
              models: without(state.models, [saved.id]),
              tests: without(state.tests, [saved.id]),
            }));
          }
          const origin = saved.locality === 'cloud' ? originOf(saved.baseUrl) : null;
          if (origin !== null && get().consents[origin] === undefined) {
            const consent = await backend
              .consentStatus(origin)
              .catch((): ConsentStatus => ({ origin, granted: false }));
            set((state) => ({ consents: { ...state.consents, [origin]: consent } }));
          }
          if (saved.locality !== 'cloud') {
            void runTest(saved.id);
          }
          return saved;
        } catch (error) {
          if (draft.id !== undefined) {
            notice(draft.id, message(error));
          }
          throw error;
        }
      },

      async setDefaultModel(profileId, model) {
        const entry = profile(profileId);
        if (entry === undefined) {
          return;
        }
        try {
          replaceProfile(
            await backend.save({
              id: entry.id,
              label: entry.label,
              adapter: entry.adapter,
              baseUrl: entry.baseUrl,
              defaultModel: model,
            }),
          );
          notice(profileId, null);
        } catch (error) {
          notice(profileId, message(error));
        }
      },

      reviewConsent(profileId, requested) {
        const entry = profile(profileId);
        const origin = requested ?? (entry === undefined ? null : consentOriginFor(entry));
        if (entry === undefined || origin === null) {
          return;
        }
        set({
          consentPrompt: {
            origin,
            profileId,
            mode: hasConsent(get().consents, origin) ? 'review' : 'ask',
            viaOllamaCloud: origin === OLLAMA_CLOUD_ORIGIN && entry.locality !== 'cloud',
          },
        });
      },

      async grantConsent() {
        const prompt = get().consentPrompt;
        if (prompt === null || get().granting) {
          return;
        }
        set({ granting: true });
        try {
          const consent = await backend.grantConsent(prompt.origin);
          set((state) => ({
            consents: { ...state.consents, [prompt.origin]: consent },
            consentPrompt: null,
            granting: false,
          }));
          if (consent.granted && prompt.then !== undefined) {
            // Checked again: the action may need a second origin (a cloud model on a cloud
            // endpoint), which is asked for next instead of being skipped.
            await gated(prompt.then, prompt.role);
          }
        } catch (error) {
          set({ granting: false, consentPrompt: null });
          notice(prompt.profileId, message(error));
        }
      },

      async revokeConsent(origin) {
        try {
          const consent = await backend.revokeConsent(origin);
          const affected = get()
            .profiles.filter((entry) => consentOriginFor(entry) === origin)
            .map((entry) => entry.id);
          set((state) => ({
            consents: { ...state.consents, [origin]: consent },
            consentPrompt: state.consentPrompt?.origin === origin ? null : state.consentPrompt,
            // Nothing learned from that origin is kept around after the consent is gone.
            models: without(state.models, affected),
            tests: without(state.tests, affected),
          }));
        } catch (error) {
          const prompt = get().consentPrompt;
          if (prompt !== null) {
            notice(prompt.profileId, message(error));
          }
        }
      },

      closeConsent() {
        if (!get().granting) {
          set({ consentPrompt: null });
        }
      },
    };
  });
  return store;
}

let appStore: StoreApi<ProvidersState> | undefined;

/** Installs the app's provider store (once, at startup). */
export function installProvidersStore(store: StoreApi<ProvidersState>): void {
  appStore = store;
}

export function providersStore(): StoreApi<ProvidersState> {
  if (appStore === undefined) {
    throw new Error('No providers store installed');
  }
  return appStore;
}

export function useProviders<T>(selector: (state: ProvidersState) => T): T {
  return useStore(providersStore(), selector);
}
