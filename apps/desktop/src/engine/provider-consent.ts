/**
 * Which origins need a stored consent before a request for a profile and model (SPEC §3.5, §4.8),
 * computed the way the engine does: the endpoint origin of a cloud profile, plus Ollama's cloud
 * for a cloud-backed Ollama model. A model the list does not (yet) show is classified by its name,
 * so a saved `-cloud` model never passes as local.
 */
import { originOf } from '../ui/providers';
import { OLLAMA_CLOUD_ORIGIN, type ProviderModel, type ProviderProfile } from './provider-types';

/** Ollama names cloud-backed models with a `-cloud` / `:cloud` tag suffix. */
const CLOUD_MODEL_NAME = /[-:]cloud$/i;

export function isCloudModelName(model: string): boolean {
  return CLOUD_MODEL_NAME.test(model.trim());
}

/**
 * The model as the list reports it or, when the list does not have it, as its name says. Only
 * the Ollama adapter serves cloud-backed models through its own endpoint.
 */
export function resolveModel(
  profile: Pick<ProviderProfile, 'adapter'>,
  listed: readonly ProviderModel[] | undefined,
  model: string | undefined,
): ProviderModel | undefined {
  if (model === undefined || model.trim() === '') {
    return undefined;
  }
  const entry = listed?.find((item) => item.id === model);
  if (entry !== undefined) {
    return entry;
  }
  return { id: model, cloudBacked: profile.adapter === 'ollama' && isCloudModelName(model) };
}

/** Every origin that needs a consent before a request for this profile (and model). */
export function requiredConsentOrigins(
  profile: Pick<ProviderProfile, 'adapter' | 'baseUrl' | 'locality'>,
  model?: ProviderModel,
): string[] {
  const origins: string[] = [];
  const endpoint = profile.locality === 'cloud' ? originOf(profile.baseUrl) : null;
  if (endpoint !== null) {
    origins.push(endpoint);
  }
  if (profile.adapter === 'ollama' && model?.cloudBacked === true) {
    if (!origins.includes(OLLAMA_CLOUD_ORIGIN)) {
      origins.push(OLLAMA_CLOUD_ORIGIN);
    }
  }
  return origins;
}
