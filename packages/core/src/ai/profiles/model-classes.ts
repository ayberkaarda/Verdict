// Where an Ollama model runs (SPEC §4.8). A model name without a `-cloud` suffix can still be a
// remote-backed alias, which only the server's model list reveals. The provider gate records each
// listed model as local or cloud-backed per profile and canonical origin, and refuses a model it
// has never classified; persisting the map lets a restored role keep its classification.
import { z } from 'zod';
import type { SettingsStore } from './settings-store.js';

export const MODEL_CLASSES_SETTINGS_KEY = 'ai.ollamaModelClasses';

export interface ModelClassStore {
  /** `true` cloud-backed, `false` local, `null` never classified. */
  get(profileId: string, origin: string, model: string): boolean | null;
  set(profileId: string, origin: string, model: string, cloudBacked: boolean): void;
}

function keyOf(profileId: string, origin: string, model: string): string {
  return JSON.stringify([profileId, origin, model]);
}

/** Classifications for one process (the default for a gate created without a store). */
export class MemoryModelClassStore implements ModelClassStore {
  readonly #classes = new Map<string, boolean>();

  get(profileId: string, origin: string, model: string): boolean | null {
    return this.#classes.get(keyOf(profileId, origin, model)) ?? null;
  }

  set(profileId: string, origin: string, model: string, cloudBacked: boolean): void {
    this.#classes.set(keyOf(profileId, origin, model), cloudBacked);
  }
}

const EntrySchema = z.object({
  profileId: z.string().min(1),
  origin: z.string().min(1),
  model: z.string().min(1).max(200),
  cloudBacked: z.boolean(),
});
type Entry = z.infer<typeof EntrySchema>;

/** At most this many classifications are kept; the oldest are dropped first. */
const MAX_ENTRIES = 2000;

/** Classifications persisted in `settings`, so they survive restarts. */
export class SettingsModelClassStore implements ModelClassStore {
  readonly #settings: SettingsStore;

  constructor(settings: SettingsStore) {
    this.#settings = settings;
  }

  get(profileId: string, origin: string, model: string): boolean | null {
    const entry = this.#entries().find(
      (item) => item.profileId === profileId && item.origin === origin && item.model === model,
    );
    return entry?.cloudBacked ?? null;
  }

  set(profileId: string, origin: string, model: string, cloudBacked: boolean): void {
    const entries = this.#entries().filter(
      (item) => !(item.profileId === profileId && item.origin === origin && item.model === model),
    );
    entries.push({ profileId, origin, model, cloudBacked });
    this.#settings.write(MODEL_CLASSES_SETTINGS_KEY, entries.slice(-MAX_ENTRIES));
  }

  #entries(): Entry[] {
    const raw = this.#settings.read(MODEL_CLASSES_SETTINGS_KEY);
    if (!Array.isArray(raw)) return [];
    const entries: Entry[] = [];
    for (const item of raw) {
      const parsed = EntrySchema.safeParse(item);
      if (parsed.success) entries.push(parsed.data);
    }
    return entries;
  }
}
