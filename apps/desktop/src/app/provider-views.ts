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
import { type ProvidersState, calibrationKey, useProviders } from '../engine/providers-store';
import { type StatusWord, consentOriginFor, effectiveLocality, roleStatus } from '../ui/providers';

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
  const modelInfo =
    models?.status === 'ready' && binding !== null
      ? models.value.find((entry) => entry.id === binding.model)
      : undefined;
  const test = binding === null ? undefined : state.tests[binding.profileId];
  const origin = profile === undefined ? null : consentOriginFor(profile, modelInfo);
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
