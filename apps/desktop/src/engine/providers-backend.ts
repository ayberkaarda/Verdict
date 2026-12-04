import { engineCall } from './client';
import type {
  CalibrationResult,
  ConnectionTestResult,
  ConsentStatus,
  EndpointLocality,
  KeyStorage,
  ProfileDraft,
  ProviderAdapter,
  ProviderModel,
  ProviderProfile,
  RoleBinding,
  RoleBindings,
} from './provider-types';
import type { RunMode } from './run-events';

/**
 * Everything the provider screens need from the engine (SPEC §3.5, §4.8, §10). The desktop app
 * talks to the engine through the shell; the headless preview and tests use the demo backend
 * (`src/dev/demo-providers.ts`).
 *
 * The backend does not decide consent: callers must not ask for models, a connection test or a
 * calibration of a cloud profile before its origin has a stored consent. The providers store
 * enforces that; the engine refuses such requests as well.
 */
export interface ProvidersBackend {
  list(): Promise<ProviderProfile[]>;
  save(draft: ProfileDraft): Promise<ProviderProfile>;
  /**
   * Writes the key to the keyring (or the session when there is none); it never comes back. With
   * `origin` (the endpoint origin the key form showed), the engine stores nothing unless that is
   * still the profile's origin.
   */
  setKey(profileId: string, key: string, origin?: string): Promise<ProviderProfile>;
  removeKey(profileId: string): Promise<ProviderProfile>;
  models(profileId: string): Promise<ProviderModel[]>;
  test(profileId: string, model: string | null): Promise<ConnectionTestResult>;
  getRoles(): Promise<RoleBindings>;
  setRoles(roles: RoleBindings): Promise<RoleBindings>;
  consentStatus(origin: string): Promise<ConsentStatus>;
  grantConsent(origin: string): Promise<ConsentStatus>;
  revokeConsent(origin: string): Promise<ConsentStatus>;
  recalibrate(profileId: string, model: string): Promise<CalibrationResult>;
  /** The cached calibration of a profile and model, `null` when none exists yet. */
  calibration(profileId: string, model: string): Promise<CalibrationResult | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function fail(what: string): never {
  throw new Error(`The engine returned no ${what}.`);
}

const ADAPTERS = new Set<string>(['ollama', 'openai-compatible', 'anthropic']);
const LOCALITIES = new Set<string>(['local', 'user-trusted', 'cloud']);
const MODES = new Set<string>(['quick', 'standard', 'deep']);

// The engine validates params and every result against the shared contract before it replies;
// these readers additionally keep any field the renderer does not know out of its state.

export function readProfile(value: unknown): ProviderProfile {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['label'] !== 'string' ||
    typeof value['adapter'] !== 'string' ||
    !ADAPTERS.has(value['adapter']) ||
    typeof value['baseUrl'] !== 'string' ||
    typeof value['locality'] !== 'string' ||
    !LOCALITIES.has(value['locality']) ||
    typeof value['keyStored'] !== 'boolean' ||
    typeof value['builtIn'] !== 'boolean'
  ) {
    return fail('provider profile');
  }
  const profile: ProviderProfile = {
    id: value['id'],
    label: value['label'],
    adapter: value['adapter'] as ProviderAdapter,
    baseUrl: value['baseUrl'],
    locality: value['locality'] as EndpointLocality,
    keyStored: value['keyStored'],
    builtIn: value['builtIn'],
  };
  const storage = value['keyStorage'];
  if (storage === 'keyring' || storage === 'session') {
    profile.keyStorage = storage satisfies KeyStorage;
  }
  if (typeof value['defaultModel'] === 'string' && value['defaultModel'] !== '') {
    profile.defaultModel = value['defaultModel'];
  }
  return profile;
}

function readList<T>(value: unknown, key: string, read: (item: unknown) => T): T[] {
  const list = Array.isArray(value) ? value : isRecord(value) ? value[key] : undefined;
  if (!Array.isArray(list)) {
    return fail(key);
  }
  return list.map(read);
}

export function readModel(value: unknown): ProviderModel {
  if (typeof value === 'string') {
    return { id: value, cloudBacked: false };
  }
  if (!isRecord(value) || typeof value['id'] !== 'string') {
    return fail('model');
  }
  return { id: value['id'], cloudBacked: value['cloudBacked'] === true };
}

function readBinding(value: unknown): RoleBinding | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value) || typeof value['profileId'] !== 'string') {
    return fail('role binding');
  }
  const model = value['model'];
  return { profileId: value['profileId'], model: typeof model === 'string' ? model : '' };
}

export function readRoles(value: unknown): RoleBindings {
  if (!isRecord(value)) {
    return fail('model roles');
  }
  return { planner: readBinding(value['planner']), analyzer: readBinding(value['analyzer']) };
}

export function readConsent(value: unknown, origin: string): ConsentStatus {
  if (!isRecord(value) || typeof value['granted'] !== 'boolean') {
    return fail('consent status');
  }
  const grantedAt = value['grantedAt'];
  return {
    origin: typeof value['origin'] === 'string' ? value['origin'] : origin,
    granted: value['granted'],
    ...(typeof grantedAt === 'number' ? { grantedAt } : {}),
  };
}

export function readTestResult(value: unknown): ConnectionTestResult {
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') {
    return fail('connection test result');
  }
  if (value['ok']) {
    const latency = value['latencyMs'];
    return {
      ok: true,
      latencyMs: typeof latency === 'number' ? latency : 0,
      modelAvailable: value['modelAvailable'] !== false,
    };
  }
  const message = value['message'];
  return {
    ok: false,
    message: typeof message === 'string' && message !== '' ? message : 'The connection failed.',
  };
}

/** Accepts a per-mode record or a single number (the Quick estimate). */
export function readCalibration(value: unknown, now: number): CalibrationResult {
  if (!isRecord(value) || typeof value['tokensPerSec'] !== 'number') {
    return fail('calibration');
  }
  const raw = value['estimatedTests'];
  const estimatedTests: Partial<Record<RunMode, number>> = {};
  if (typeof raw === 'number') {
    estimatedTests.quick = raw;
  } else if (isRecord(raw)) {
    for (const [mode, count] of Object.entries(raw)) {
      if (MODES.has(mode) && typeof count === 'number') {
        estimatedTests[mode as RunMode] = count;
      }
    }
  }
  const measuredAt = value['measuredAt'];
  return {
    tokensPerSec: value['tokensPerSec'],
    estimatedTests,
    measuredAt: typeof measuredAt === 'number' ? measuredAt : now,
    estimated: value['estimated'] === true,
  };
}

/** The engine behind the desktop shell; every method is typed by the shared contract. */
export function createEngineProvidersBackend(): ProvidersBackend {
  const call = engineCall;
  return {
    async list() {
      return readList(await call('engine.providers.list', {}), 'profiles', readProfile);
    },
    async save(draft) {
      return readProfile(await call('engine.providers.save', draft));
    },
    async setKey(profileId, key, origin) {
      return readProfile(
        await call(
          'engine.providers.setKey',
          origin === undefined ? { profileId, key } : { profileId, key, origin },
        ),
      );
    },
    async removeKey(profileId) {
      return readProfile(await call('engine.providers.removeKey', { profileId }));
    },
    async models(profileId) {
      return readList(await call('engine.providers.models', { profileId }), 'models', readModel);
    },
    async test(profileId, model) {
      return readTestResult(
        await call('engine.providers.test', model === null ? { profileId } : { profileId, model }),
      );
    },
    async getRoles() {
      return readRoles(await call('engine.providers.roles.get', {}));
    },
    async setRoles(roles) {
      return readRoles(await call('engine.providers.roles.set', roles));
    },
    async consentStatus(origin) {
      return readConsent(await call('engine.providers.consent.status', { origin }), origin);
    },
    async grantConsent(origin) {
      return readConsent(await call('engine.providers.consent.grant', { origin }), origin);
    },
    async revokeConsent(origin) {
      return readConsent(await call('engine.providers.consent.revoke', { origin }), origin);
    },
    async recalibrate(profileId, model) {
      return readCalibration(
        await call('engine.providers.recalibrate', { profileId, model }),
        Date.now(),
      );
    },
    async calibration(profileId, model) {
      try {
        const value = await call('engine.providers.calibration.get', { profileId, model });
        return value === null ? null : readCalibration(value, Date.now());
      } catch {
        // An engine without a cached-calibration lookup: the estimate appears after Recalibrate.
        return null;
      }
    },
  };
}
