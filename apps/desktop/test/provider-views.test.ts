import { describe, expect, it } from 'vitest';
import { roleView } from '../src/app/provider-views';
import { DEMO_PROFILES } from '../src/dev/demo-providers';
import { OLLAMA_CLOUD_ORIGIN, type ProviderProfile } from '../src/engine/provider-types';
import type { ProvidersState } from '../src/engine/providers-store';

type Inputs = Pick<ProvidersState, 'roles' | 'profiles' | 'models' | 'tests' | 'consents'>;

function profile(id: string): ProviderProfile {
  const found = DEMO_PROFILES.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(id);
  }
  return found;
}

function inputs(model: string, overrides: Partial<Inputs> = {}): Inputs {
  return {
    roles: { planner: { profileId: 'ollama', model }, analyzer: null },
    profiles: [profile('ollama')],
    models: {},
    tests: {},
    consents: {},
    ...overrides,
  };
}

describe('roleView', () => {
  it('shows a saved -cloud model as cloud before the model list has loaded', () => {
    const view = roleView(inputs('gpt-oss:120b-cloud'), 'planner');
    expect(view.modelInfo).toEqual({ id: 'gpt-oss:120b-cloud', cloudBacked: true });
    expect(view.locality).toBe('cloud');
    expect(view.status).toMatchObject({ tone: 'warn', word: 'needs consent' });
  });

  it('keeps a local model local and takes the list entry once it is there', () => {
    expect(roleView(inputs('qwen2.5-coder:7b'), 'planner').locality).toBe('local');
    const listed = roleView(
      inputs('team-model', {
        models: {
          ollama: { status: 'ready', value: [{ id: 'team-model', cloudBacked: true }] },
        },
      }),
      'planner',
    );
    expect(listed.locality).toBe('cloud');
  });

  it('is ready once Ollama’s cloud is allowed for a cloud-backed model', () => {
    const view = roleView(
      inputs('gpt-oss:120b-cloud', {
        consents: { [OLLAMA_CLOUD_ORIGIN]: { origin: OLLAMA_CLOUD_ORIGIN, granted: true } },
      }),
      'planner',
    );
    expect(view.status.tone).toBe('passed');
  });
});
