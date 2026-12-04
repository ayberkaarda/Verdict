// LLM options of `verdict run` (SPEC §3.5, §4.8, §11.1): `--planner <profile[:model]>` and
// `--analyzer <profile[:model]>` override the roles stored by the desktop app, and
// `--allow-cloud-provider <origin>` (repeatable) grants a cloud origin for this process only; in a
// TTY a missing consent is asked. Only those grants count: a consent the desktop app stored never
// lets a headless run send project data or read a key. API keys come from the keyring entries the
// desktop app wrote or from the environment variable the profile names, each bound to its origin;
// never from argv.
import {
  cloudConsentText,
  createSecretStore,
  createStoredLlmStage,
  DbSettingsStore,
  InMemorySecretStore,
  parseConsentOrigin,
  ProviderProfileStore,
  type CloudConsentCheck,
  type DatabaseService,
  type LlmStage,
  type RoleAssignments,
  type RoleSelection,
  type SecretStore,
} from '@verdict/core';
import { TEST_PASSWORD_VARIABLE, TEST_USERNAME_VARIABLE } from './auth.js';

export interface LlmFlags {
  /** `--planner <profile[:model]>` */
  readonly planner?: string | undefined;
  /** `--analyzer <profile[:model]>` */
  readonly analyzer?: string | undefined;
  /** `--allow-cloud-provider <origin>`, repeatable. */
  readonly allowCloudProvider?: readonly string[] | undefined;
  /** `--no-llm`: run LLM-free. */
  readonly noLlm?: boolean | undefined;
}

export interface LlmIo {
  /** Environment the profile's key variable is read from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Opens the OS keyring; only called when a key is looked up. */
  readonly secrets?: (() => Promise<SecretStore>) | undefined;
  /** Asks in a TTY; undefined when nobody can answer. */
  readonly ask?: ((question: string) => Promise<string>) | undefined;
  readonly stderr: NodeJS.WritableStream;
}

/** This invocation's consents: `--allow-cloud-provider` origins plus TTY answers. */
class FlagConsents implements CloudConsentCheck {
  private readonly origins = new Set<string>();

  add(origin: string): void {
    this.origins.add(parseConsentOrigin(origin));
  }

  isConsented(origin: string): boolean {
    try {
      return this.origins.has(parseConsentOrigin(origin));
    } catch {
      return false;
    }
  }
}

/** Splits `profile[:model]` at the first colon; model names may contain colons themselves. */
export function parseRoleFlag(value: string): {
  readonly profileId: string;
  readonly model: string | null;
} {
  const text = value.trim();
  const colon = text.indexOf(':');
  if (colon === -1) return { profileId: text, model: null };
  const model = text.slice(colon + 1).trim();
  return { profileId: text.slice(0, colon).trim(), model: model === '' ? null : model };
}

const yes = (answer: string): boolean => /^\s*y(?:es)?\s*$/i.test(answer);

/**
 * Why an `--allow-cloud-provider` value is refused, or null. The reasons are fixed texts: a value
 * with embedded credentials or a key-bearing query must never be echoed back.
 */
function consentRefusal(value: string): string | null {
  const text = value.trim();
  if (!URL.canParse(text)) return 'not an absolute origin (give scheme://host[:port])';
  const url = new URL(text);
  if (url.username !== '' || url.password !== '') return 'an origin must not contain credentials';
  if (url.protocol !== 'https:') return 'cloud providers must use https';
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
    return 'give the origin only (scheme://host[:port]), without a path, query or fragment';
  }
  try {
    parseConsentOrigin(text);
    return null;
  } catch {
    return 'not a valid origin';
  }
}

/** A rejected value as it may be shown: scheme and host only, everything else elided. */
function redactedOrigin(value: string): string {
  const text = value.trim();
  if (!URL.canParse(text)) return '(the given value)';
  const url = new URL(text);
  const credentials = url.username !== '' || url.password !== '' ? '***@' : '';
  const rest =
    (url.pathname !== '/' && url.pathname !== '' ? '/…' : '') +
    (url.search === '' ? '' : '?…') +
    (url.hash === '' ? '' : '#…');
  return `${url.protocol}//${credentials}${url.host}${rest}`;
}

/** Variables that commonly hold a model provider's API key. */
const COMMON_KEY_VARIABLES = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'MISTRAL_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'XAI_API_KEY',
  'PERPLEXITY_API_KEY',
  'COHERE_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'OLLAMA_API_KEY',
];

/**
 * The environment a managed launch inherits: `env` without any provider key variable (those the
 * profiles name, `keyVariables`, and the common ones) and without the test credentials, compared
 * case-insensitively. The values of dropped variables are never read.
 */
export function childEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  keyVariables: readonly string[] = [],
): Record<string, string> {
  const drop = new Set(
    [...COMMON_KEY_VARIABLES, ...keyVariables, TEST_USERNAME_VARIABLE, TEST_PASSWORD_VARIABLE].map(
      (name) => name.toUpperCase(),
    ),
  );
  const out: Record<string, string> = {};
  for (const name of Object.keys(env)) {
    if (drop.has(name.toUpperCase())) continue;
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * Every environment variable a provider key may come from: the variable each profile names
 * (built-in and custom), plus the common ones.
 */
export function providerKeyVariables(db: DatabaseService): string[] {
  const profiles = new ProviderProfileStore(new DbSettingsStore(db), new InMemorySecretStore());
  const named = profiles
    .list()
    .flatMap((profile) => (profile.apiKeyEnv === null ? [] : [profile.apiKeyEnv.name]));
  return [...new Set([...COMMON_KEY_VARIABLES, ...named])];
}

async function openSecrets(io: LlmIo): Promise<SecretStore> {
  try {
    return await (io.secrets ?? (() => createSecretStore()))();
  } catch {
    // No keyring: keys can still come from the profile's environment variable.
    return new InMemorySecretStore('The OS keyring is not available.');
  }
}

/**
 * The LLM stage for one `verdict run`, or a usage error. `undefined` stage: LLM-free (`--no-llm`,
 * or no role stored and none given).
 */
export async function buildLlmStage(
  db: DatabaseService,
  flags: LlmFlags,
  io: LlmIo,
): Promise<{ readonly stage: LlmStage | undefined } | { readonly error: string }> {
  if (flags.noLlm === true) return { stage: undefined };
  const profiles = new ProviderProfileStore(new DbSettingsStore(db), new InMemorySecretStore());
  const stored = profiles.roles();
  const overrides: { -readonly [K in keyof RoleAssignments]?: RoleSelection } = {};
  for (const role of ['planner', 'analyzer'] as const) {
    const value = flags[role];
    if (value === undefined) continue;
    const { profileId, model } = parseRoleFlag(value);
    if (profiles.get(profileId) === undefined) {
      const known = profiles
        .list()
        .map((profile) => profile.id)
        .join(', ');
      return { error: `--${role}: unknown provider profile "${profileId}" (known: ${known})` };
    }
    const fallback = stored[role]?.profileId === profileId ? stored[role].model : null;
    const chosen = model ?? fallback;
    if (chosen === null) {
      return { error: `--${role}: give the model as --${role} ${profileId}:<model>` };
    }
    overrides[role] = { profileId, model: chosen };
  }
  if (
    (overrides.planner ?? stored.planner) === null &&
    (overrides.analyzer ?? stored.analyzer) === null
  ) {
    return { stage: undefined };
  }

  const consents = new FlagConsents();
  for (const origin of flags.allowCloudProvider ?? []) {
    const refusal = consentRefusal(origin);
    if (refusal !== null) {
      return { error: `--allow-cloud-provider ${redactedOrigin(origin)}: ${refusal}` };
    }
    consents.add(origin);
  }
  const stage = createStoredLlmStage({
    db,
    secrets: () => openSecrets(io),
    consents,
    env: io.env,
    roles: overrides,
    consentHint: (origin) => `run again with --allow-cloud-provider ${origin}`,
  });

  // SPEC §4.8: in a TTY a missing consent is asked; otherwise the role is refused.
  for (const origin of stage.missingConsents()) {
    if (io.ask === undefined) continue;
    io.stderr.write(`\n${cloudConsentText(origin)}\n`);
    if (yes(await io.ask(`Allow sending prompts to ${origin} for this run? [y/N] `))) {
      consents.add(origin);
    }
  }
  return { stage };
}
