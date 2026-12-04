// Endpoint and model locality (SPEC §3.5, §4.8). A loopback base URL is local for the built-in
// local servers and a user-trusted endpoint for anything the user configured; every other base URL
// is a cloud provider that must use https and needs consent for its exact origin. A loopback
// endpoint does not make a model local: Ollama cloud-backed models are cloud.
import { isLoopbackAddress } from '../../network/safe-http-client.js';
import { normaliseOrigin } from '../../network/origin-set.js';
import type { EndpointLocality, ModelInfo, ProviderAdapter } from '../provider.js';
import type { ProviderProfile } from './types.js';

/** The destination a cloud-backed Ollama model sends prompts to; its consent names this origin. */
export const OLLAMA_CLOUD_ORIGIN = 'https://ollama.com:443';

export type EndpointRefusal = 'invalid_url' | 'insecure_http' | 'credentials_in_url';

export interface ProviderEndpoint {
  /** Canonical `scheme://host:port`. */
  readonly origin: string;
  readonly locality: EndpointLocality;
  /** True when the host is a loopback name or literal; the HTTP client then checks the connected address. */
  readonly loopback: boolean;
  /** The origin whose consent every request needs, or `null` for local and user-trusted endpoints. */
  readonly consentOrigin: string | null;
}

export type EndpointClassification =
  | { readonly ok: true; readonly endpoint: ProviderEndpoint }
  | { readonly ok: false; readonly reason: EndpointRefusal; readonly message: string };

/** `localhost`, `*.localhost`, `127.0.0.0/8` and `::1` (bracketed or not). */
export function isLoopbackHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  return isLoopbackAddress(name);
}

/** Built-in servers that run on this machine; any other loopback endpoint is user-trusted. */
function isBuiltInLocal(profile: Pick<ProviderProfile, 'kind' | 'builtIn'>): boolean {
  return profile.builtIn && (profile.kind === 'ollama' || profile.kind === 'lmstudio');
}

export function classifyEndpoint(
  profile: Pick<ProviderProfile, 'kind' | 'builtIn' | 'baseUrl'>,
): EndpointClassification {
  if (!URL.canParse(profile.baseUrl)) {
    return { ok: false, reason: 'invalid_url', message: 'The base URL is not an absolute URL' };
  }
  const url = new URL(profile.baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_url', message: `Unsupported scheme ${url.protocol}` };
  }
  if (url.username !== '' || url.password !== '') {
    return {
      ok: false,
      reason: 'credentials_in_url',
      message: 'The base URL must not contain credentials',
    };
  }
  let origin: string;
  try {
    origin = normaliseOrigin(url);
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid_url',
      message: error instanceof Error ? error.message : 'Invalid base URL',
    };
  }
  if (isLoopbackHost(url.hostname)) {
    return {
      ok: true,
      endpoint: {
        origin,
        locality: isBuiltInLocal(profile) ? 'local' : 'user-trusted',
        loopback: true,
        consentOrigin: null,
      },
    };
  }
  if (url.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'insecure_http',
      message: 'A provider that is not on this machine must use https',
    };
  }
  return {
    ok: true,
    endpoint: { origin, locality: 'cloud', loopback: false, consentOrigin: origin },
  };
}

/** Ollama names cloud-backed models with a `-cloud` suffix on the tag (`name:size-cloud`, `name:cloud`). */
export function isCloudModelName(model: string): boolean {
  return /[-:]cloud$/i.test(model.trim());
}

export interface ModelDestination {
  readonly locality: EndpointLocality;
  /** True when the model itself runs off the machine behind a loopback endpoint. */
  readonly cloudModel: boolean;
  /** Every origin whose consent is needed before a request for this model. */
  readonly consentOrigins: readonly string[];
  /** Whether the "Cloud model" badge is shown for a role using this model. */
  readonly badge: boolean;
}

/**
 * Where a request for `model` ends up. Only the Ollama adapter serves cloud-backed models through
 * its own endpoint; they need the Ollama cloud consent in addition to any endpoint consent.
 */
export function modelDestination(
  endpoint: ProviderEndpoint,
  adapter: ProviderAdapter,
  model: string | ModelInfo | null,
  knownCloudModels: ReadonlySet<string> = new Set(),
): ModelDestination {
  const name = model === null ? null : typeof model === 'string' ? model : model.id;
  const cloudModel =
    adapter === 'ollama' &&
    name !== null &&
    ((typeof model === 'object' && model?.cloudBacked === true) ||
      isCloudModelName(name) ||
      knownCloudModels.has(name));
  const consentOrigins: string[] = [];
  if (endpoint.consentOrigin !== null) consentOrigins.push(endpoint.consentOrigin);
  if (cloudModel && !consentOrigins.includes(OLLAMA_CLOUD_ORIGIN)) {
    consentOrigins.push(OLLAMA_CLOUD_ORIGIN);
  }
  const locality: EndpointLocality = cloudModel ? 'cloud' : endpoint.locality;
  return { locality, cloudModel, consentOrigins, badge: locality === 'cloud' };
}
