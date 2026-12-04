import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  type CalibrationResult,
  type EndpointLocality,
  LLM_ROLES,
  type LlmRole,
  type ProviderModel,
  type ProviderProfile,
} from '../engine/provider-types';
import { requiredConsentOrigins, resolveModel } from '../engine/provider-consent';
import { type ProvidersState, calibrationKey, useProviders } from '../engine/providers-store';
import { type StatusWord, effectiveLocality, hasConsent, roleStatus } from '../ui/providers';

/** What the top bar, the Dashboard and Settings show for one role. */
export interface RoleView {
  role: LlmRole;
  profile: ProviderProfile | undefined;
  model: string | undefined;
  modelInfo: ProviderModel | undefined;
  locality: EndpointLocality | undefined;
  status: StatusWord;
}

type RoleInputs = Pick<ProvidersState, 'roles' | 'profiles' | 'models' | 'tests' | 'consents'>;

export function roleView(state: RoleInputs, role: LlmRole): RoleView {
  const binding = state.roles[role];
  const profile =
    binding === null ? undefined : state.profiles.find((entry) => entry.id === binding.profileId);
  const models = binding === null ? undefined : state.models[binding.profileId];
  // Until the list arrives (or when it lacks the model), the name decides: a saved `-cloud`
  // model shows as cloud at once.
  const modelInfo =
    profile === undefined
      ? undefined
      : resolveModel(
          profile,
          models?.status === 'ready' ? models.value : undefined,
          binding?.model,
        );
  const test = binding === null ? undefined : state.tests[binding.profileId];
  // The first origin still missing a consent (endpoint and Ollama's cloud), else the first one.
  const origins = profile === undefined ? [] : requiredConsentOrigins(profile, modelInfo);
  const origin = origins.find((entry) => !hasConsent(state.consents, entry)) ?? origins[0] ?? null;
  return {
    role,
    profile,
    model: binding?.model,
    modelInfo,
    locality: profile === undefined ? undefined : effectiveLocality(profile, modelInfo),
    status: roleStatus(
      profile,
      binding?.model,
      origin,
      state.consents,
      test?.status === 'ready' ? test.value : undefined,
    ),
  };
}

export function useRoleViews(): RoleView[] {
  const inputs = useProviders(
    useShallow((state): RoleInputs => ({
      roles: state.roles,
      profiles: state.profiles,
      models: state.models,
      tests: state.tests,
      consents: state.consents,
    })),
  );
  return useMemo(() => LLM_ROLES.map((role) => roleView(inputs, role)), [inputs]);
}

/** The planner's calibration, which predicts the generated tests (SPEC §3.5). */
export function plannerCalibration(state: ProvidersState): CalibrationResult | undefined {
  const binding = state.roles.planner;
  if (binding === null) {
    return undefined;
  }
  const entry = state.calibrations[calibrationKey(binding.profileId, binding.model)];
  return entry?.status === 'ready' ? (entry.value ?? undefined) : undefined;
}
