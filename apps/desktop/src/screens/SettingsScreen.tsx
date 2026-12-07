import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { type RoleView, useRoleViews } from '../app/provider-views';
import { Button } from '../components/Button';
import { AuditConsentsPanel } from '../components/AuditConsentsPanel';
import { OpenApiApprovalsPanel } from '../components/OpenApiApprovalsPanel';
import {
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  CpuIcon,
  CrossIcon,
  LinkIcon,
  LockIcon,
  PlusIcon,
  RefreshIcon,
  ShieldIcon,
  WarningIcon,
} from '../components/icons';
import { Panel } from '../components/primitives';
import { ConnectionDot, LocalityBadge, TONE_TEXT } from '../components/ProviderBadges';
import { resolveModel } from '../engine/provider-consent';
import {
  type LlmRole,
  LLM_ROLES,
  OLLAMA_CLOUD_ORIGIN,
  type ProviderProfile,
} from '../engine/provider-types';
import { calibrationKey, useProviders } from '../engine/providers-store';
import { Presence } from '../motion/Presence';
import { prefersReducedMotion } from '../motion/reduced-motion';
import { ViewTransition } from '../motion/ViewTransition';
import { PingScreen } from '../PingScreen';
import { TrustHistoryPanel } from '../components/TrustHistoryPanel';
import {
  GROUP_LABEL,
  type ProfileGroup,
  ROLE_INFO,
  checkCustomBaseUrl,
  consentOriginFor,
  estimateLine,
  groupProfiles,
  hasConsent,
  hostOf,
  isTemplate,
  keyringName,
  originOf,
  profileStatus,
  tokensPerSecText,
} from '../ui/providers';

const SECTIONS = [
  { id: 'settings-providers', label: 'Providers' },
  { id: 'settings-projects', label: 'Projects' },
  { id: 'settings-api', label: 'API operations' },
  { id: 'settings-engine', label: 'Engine' },
  { id: 'settings-trust', label: 'Trust and consent' },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

const SUBSCRIPTION_NOTE =
  "Needs an API key from the provider's developer platform. ChatGPT Plus, Claude Pro and similar subscriptions are not API keys.";

const DAY_FORMAT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const SHORT_DAY_FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

/** Settings (SPEC §10): providers first, engine diagnostics below; the nav scrolls to a section. */
export function SettingsScreen({ onPingReply }: { onPingReply: (ok: boolean) => void }) {
  const [active, setActive] = useState<SectionId>('settings-providers');
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = container.current?.closest('main') ?? null;
    const targets = SECTIONS.map((section) => document.getElementById(section.id)).filter(
      (element): element is HTMLElement => element !== null,
    );
    if (typeof IntersectionObserver === 'undefined' || targets.length === 0) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible !== undefined) {
          setActive(visible.target.id as SectionId);
        }
      },
      { root, rootMargin: '0px 0px -65% 0px' },
    );
    for (const target of targets) {
      observer.observe(target);
    }
    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={container} className="px-6 pt-7 pb-14" data-testid="settings">
      <div className="max-w-[1190px]">
        <h1 className="text-[24px] leading-[30px] font-semibold tracking-[-0.01em]">Settings</h1>
        <div className="mt-5 flex flex-wrap items-start gap-x-6 gap-y-4">
          <nav aria-label="Settings sections" className="sticky top-6 w-[200px] shrink-0">
            <ul className="space-y-1">
              {SECTIONS.map((section) => (
                <li key={section.id}>
                  <a
                    href={`#${section.id}`}
                    aria-current={active === section.id ? 'true' : undefined}
                    className="section-link flex h-9 items-center rounded-control px-3 text-[14px]"
                    onClick={(event) => {
                      event.preventDefault();
                      setActive(section.id);
                      document.getElementById(section.id)?.scrollIntoView({
                        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
                        block: 'start',
                      });
                    }}
                  >
                    {section.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="min-w-0 flex-[1_1_640px]">
            <section
              id="settings-providers"
              aria-label="Providers"
              className="scroll-mt-6 space-y-6"
            >
              <ProvidersSection />
            </section>
            <section
              id="settings-projects"
              aria-label="Projects"
              className="mt-12 scroll-mt-6 border-t border-line pt-8"
            >
              <AuditConsentsPanel />
            </section>
            <section
              id="settings-api"
              aria-label="API operations"
              className="mt-12 scroll-mt-6 border-t border-line pt-8"
            >
              <OpenApiApprovalsPanel />
            </section>
            <section
              id="settings-engine"
              aria-label="Engine"
              className="mt-12 scroll-mt-6 border-t border-line pt-8"
            >
              <div className="max-w-[560px]">
                <PingScreen onReply={onPingReply} />
              </div>
            </section>
            <section
              id="settings-trust"
              aria-label="Trust and consent"
              className="mt-12 scroll-mt-6 border-t border-line pt-8"
            >
              <TrustHistoryPanel />
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

function ProvidersSection() {
  const status = useProviders((state) => state.status);
  const error = useProviders((state) => state.error);
  const load = useProviders((state) => state.load);
  if (status === 'error') {
    return (
      <div
        role="alert"
        className="rounded-panel border border-failed/40 bg-failed/6 p-5"
        data-testid="providers-error"
      >
        <div className="flex items-center gap-2 font-semibold">
          <CrossIcon aria-hidden className="size-4 text-failed" />
          Provider settings are unavailable
        </div>
        <p className="mt-2 text-text-2">{error}</p>
        <p className="mt-1 text-small text-text-3">
          Runs still work without a model: Quick runs deterministic checks only.
        </p>
        <Button
          className="mt-4"
          size="sm"
          icon={<RefreshIcon />}
          onClick={() => {
            void load();
          }}
        >
          Try again
        </Button>
      </div>
    );
  }
  return (
    <>
      <ModelRolesPanel />
      <ProfilesPanel />
    </>
  );
}

const SEP = '␟';

function ModelRolesPanel() {
  const titleId = useId();
  const views = useRoleViews();
  return (
    <Panel
      title="Model roles"
      titleId={titleId}
      right={
        <span className="text-small text-text-3">
          Without a model, Quick runs deterministic checks only.
        </span>
      }
    >
      {views.map((view, index) => (
        <RoleRow key={view.role} view={view} last={index === views.length - 1} />
      ))}
    </Panel>
  );
}

function RoleRow({ view, last }: { view: RoleView; last: boolean }) {
  const profiles = useProviders((state) => state.profiles);
  const models = useProviders((state) => state.models);
  const consents = useProviders((state) => state.consents);
  const assign = useProviders((state) => state.assignRole);
  const notice = useProviders((state) =>
    view.profile === undefined ? undefined : state.notices[view.profile.id],
  );
  const info = ROLE_INFO[view.role];
  const selectId = useId();
  const current = view.profile === undefined ? '' : `${view.profile.id}${SEP}${view.model ?? ''}`;

  const options: { value: string; label: string; disabled?: boolean }[] = [];
  for (const profile of profiles) {
    if (isTemplate(profile)) {
      continue;
    }
    const list = models[profile.id];
    const consented = hasConsent(consents, consentOriginFor(profile));
    if (list?.status === 'ready' && list.value.length > 0) {
      for (const model of list.value) {
        options.push({
          value: `${profile.id}${SEP}${model.id}`,
          label: `${profile.label} · ${model.id}${model.cloudBacked ? ' (cloud)' : ''}`,
        });
      }
    } else if (list?.status === 'error' && profile.locality !== 'cloud') {
      options.push({
        value: `${profile.id}${SEP}`,
        label: `${profile.label} · not running`,
        disabled: true,
      });
    } else {
      options.push({
        value: `${profile.id}${SEP}`,
        label: `${profile.label} · ${consented ? 'choose a model' : 'needs cloud consent'}`,
      });
    }
  }
  if (current !== '' && !options.some((option) => option.value === current)) {
    options.unshift({
      value: current,
      label: `${view.profile?.label ?? ''} · ${view.model ?? ''}`,
    });
  }

  return (
    <div
      className={`flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4 ${last ? '' : 'border-b border-line'}`}
      data-testid={`role-${view.role}`}
    >
      <div className="min-w-[200px] flex-1">
        <label htmlFor={selectId} className="text-[14px] leading-5 font-semibold text-text">
          {info.label}
        </label>
        <p className="mt-0.5 text-text-2">{info.purpose}</p>
        {notice === undefined ? null : (
          <p role="alert" className="mt-1 text-small text-failed">
            {notice}
          </p>
        )}
      </div>
      <div className="flex w-full max-w-[560px] min-w-[300px] flex-[1_1_440px] items-center gap-3">
        <div className="relative min-w-0 flex-1">
          <select
            id={selectId}
            value={current}
            data-testid={`role-picker-${view.role}`}
            onChange={(event) => {
              const [profileId = '', model = ''] = event.target.value.split(SEP);
              void assign(
                view.role,
                profileId === '' ? null : profileId,
                model === '' ? undefined : model,
              );
            }}
            className="field cursor-pointer appearance-none pr-9 text-[13px]"
          >
            <option value="">No model · deterministic checks only</option>
            {options.map((option) => (
              <option key={option.value} value={option.value} disabled={option.disabled}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronDownIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-text-3"
          />
        </div>
        {view.locality === undefined ? (
          <span className="inline-flex h-6 shrink-0 items-center rounded-chip border border-line-2 px-2 text-small text-text-3">
            No model
          </span>
        ) : (
          <LocalityBadge locality={view.locality} />
        )}
      </div>
    </div>
  );
}

const GROUP_ICON: Record<ProfileGroup, typeof CpuIcon> = {
  local: CpuIcon,
  cloud: CloudIcon,
  custom: LinkIcon,
};

function ProfilesPanel() {
  const titleId = useId();
  const profiles = useProviders((state) => state.profiles);
  const selectedId = useProviders((state) => state.selectedProfileId);
  const select = useProviders((state) => state.select);
  const consents = useProviders((state) => state.consents);
  const tests = useProviders((state) => state.tests);
  const [adding, setAdding] = useState(false);
  const selected = adding ? undefined : profiles.find((profile) => profile.id === selectedId);
  const groups = groupProfiles(profiles);

  return (
    <Panel
      title="Profiles"
      titleId={titleId}
      right={
        <span className="text-small text-text-3">
          Local models need no key and keep everything on this machine
        </span>
      }
    >
      <div className="grid grid-cols-[minmax(220px,240px)_minmax(0,1fr)]">
        <div className="border-r border-line px-2.5 pt-4 pb-3" data-testid="profile-list">
          {groups.map(({ group, profiles: members }) => {
            const Icon = GROUP_ICON[group];
            if (members.length === 0 && group !== 'custom') {
              return null;
            }
            return (
              <div key={group} className="mb-3">
                <h3 className="flex items-center gap-2 px-2.5 pt-1 pb-2 text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
                  <Icon aria-hidden className="size-3.5" />
                  {GROUP_LABEL[group]}
                </h3>
                <ul className="space-y-0.5">
                  {members.map((profile) => {
                    const test = tests[profile.id];
                    const status = profileStatus(
                      profile,
                      consents,
                      test?.status === 'ready' ? test.value : undefined,
                    );
                    const isSelected = !adding && profile.id === selectedId;
                    return (
                      <li key={profile.id}>
                        <button
                          type="button"
                          aria-current={isSelected ? 'true' : undefined}
                          data-testid={`profile-${profile.id}`}
                          onClick={() => {
                            setAdding(false);
                            select(profile.id);
                          }}
                          className={`profile-row flex w-full items-center gap-3 rounded-card border px-2.5 py-2 text-left ${
                            isSelected ? 'border-line-2 bg-bg-2' : 'border-transparent'
                          }`}
                        >
                          <ConnectionDot tone={status.tone} />
                          <span className="min-w-0">
                            <span className="block truncate text-[14px] leading-5 text-text">
                              {profile.label}
                            </span>
                            <span className="block truncate text-small text-text-2">
                              {status.where === null ? '' : `${status.where} · `}
                              <span
                                className={
                                  status.tone === 'passed' || status.tone === 'idle'
                                    ? ''
                                    : TONE_TEXT[status.tone]
                                }
                              >
                                {status.word}
                              </span>
                            </span>
                            {profile.locality === 'user-trusted' ? (
                              <span className="block truncate text-small text-text-3">
                                user-trusted endpoint
                              </span>
                            ) : null}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {group === 'custom' ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<PlusIcon />}
                    className="mt-1 ml-1"
                    aria-pressed={adding}
                    data-testid="add-profile"
                    onClick={() => {
                      setAdding(true);
                    }}
                  >
                    Add profile
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
        <div className="min-w-0 px-6 pt-5 pb-6">
          <ViewTransition viewKey={adding ? 'new' : (selected?.id ?? 'none')}>
            {adding ? (
              <NewProfileEditor
                onDone={(saved) => {
                  setAdding(false);
                  if (saved !== null) {
                    select(saved.id);
                  }
                }}
              />
            ) : selected === undefined ? (
              <p className="text-text-3">Choose a profile.</p>
            ) : (
              <ProfileEditor profile={selected} />
            )}
          </ViewTransition>
        </div>
      </div>
    </Panel>
  );
}

function FieldLabel({ htmlFor, children }: { htmlFor?: string | undefined; children: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-2 block text-[13px] leading-5 font-medium text-text-2">
      {children}
    </label>
  );
}

function usedBy(profileId: string, roles: Record<LlmRole, { profileId: string } | null>): string {
  const names = LLM_ROLES.filter((role) => roles[role]?.profileId === profileId).map(
    (role) => ROLE_INFO[role].label,
  );
  return names.length === 0 ? 'Not used by a role' : `Used by ${names.join(' and ')}`;
}

function ProfileEditor({ profile }: { profile: ProviderProfile }) {
  const roles = useProviders((state) => state.roles);
  const models = useProviders((state) => state.models[profile.id]);
  const consents = useProviders((state) => state.consents);
  const notice = useProviders((state) => state.notices[profile.id]);
  const setDefaultModel = useProviders((state) => state.setDefaultModel);
  const loadModels = useProviders((state) => state.loadModels);
  const origin = consentOriginFor(profile);
  const consented = hasConsent(consents, origin);
  const modelId = useId();
  const cloudBacked = models?.status === 'ready' && models.value.some((model) => model.cloudBacked);
  const listed = models?.status === 'ready' ? models.value : undefined;
  // A cloud-backed model on this (local) Ollama server has its own consent, shown on this profile.
  const roleUsesCloudModel = LLM_ROLES.some((role) => {
    const binding = roles[role];
    return (
      binding?.profileId === profile.id &&
      resolveModel(profile, listed, binding.model)?.cloudBacked === true
    );
  });
  const showOllamaCloud =
    profile.adapter === 'ollama' &&
    origin !== OLLAMA_CLOUD_ORIGIN &&
    (cloudBacked || roleUsesCloudModel || consents[OLLAMA_CLOUD_ORIGIN]?.granted === true);
  // A key may only be entered for the endpoint that is saved, never for an unsaved edit.
  const [endpointPending, setEndpointPending] = useState(false);

  const modelValue = profile.defaultModel ?? '';
  let modelOptions: ReactNode;
  let modelDisabled = false;
  if (!consented) {
    modelDisabled = true;
    modelOptions = (
      <option value={modelValue}>
        {modelValue === '' ? 'Allow cloud use to list models' : modelValue}
      </option>
    );
  } else if (models === undefined || models.status === 'loading') {
    modelDisabled = true;
    modelOptions = (
      <option value={modelValue}>{models === undefined ? modelValue : 'Loading models…'}</option>
    );
  } else if (models.status === 'error') {
    modelDisabled = true;
    modelOptions = (
      <option value={modelValue}>{modelValue === '' ? 'No models' : modelValue}</option>
    );
  } else {
    modelOptions = (
      <>
        {modelValue === '' ? <option value="">Choose a model</option> : null}
        {models.value.some((model) => model.id === modelValue) || modelValue === '' ? null : (
          <option value={modelValue}>{modelValue}</option>
        )}
        {models.value.map((model) => (
          <option key={model.id} value={model.id}>
            {model.id}
            {model.cloudBacked ? ' (cloud)' : ''}
          </option>
        ))}
      </>
    );
  }

  return (
    <div data-testid="profile-editor">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="text-[18px] leading-6 font-semibold">{profile.label}</h3>
        <LocalityBadge locality={profile.locality} testId="editor-locality" />
        <span className="inline-flex h-6 items-center rounded-chip bg-bg-3 px-2 text-small text-text-2">
          {profile.builtIn ? 'Built-in profile' : 'Custom profile'}
        </span>
        <span className="ml-auto text-small text-text-3">{usedBy(profile.id, roles)}</span>
      </div>
      {profile.locality === 'user-trusted' ? (
        <p className="mt-3 flex gap-2 text-small text-text-2" data-testid="user-trusted-note">
          <LinkIcon aria-hidden className="mt-px size-3.5 shrink-0 text-text-3" />
          User-trusted endpoint: Verdict cannot see where this server forwards requests. It is
          treated as local because you set it up.
        </p>
      ) : null}
      <Presence show={notice !== undefined}>
        <p role="alert" className="mt-3 flex items-center gap-2 text-small text-failed">
          <CrossIcon aria-hidden className="size-3.5 shrink-0" />
          {notice}
        </p>
      </Presence>

      <div className="mt-5 grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-x-5 gap-y-4">
        <div>
          {profile.builtIn ? (
            <>
              <FieldLabel>Endpoint</FieldLabel>
              <div
                className="field flex items-center truncate text-[13px] text-text-2"
                data-testid="endpoint"
              >
                {profile.baseUrl}
              </div>
              <p className="mt-2 text-small text-text-3">Fixed for built-in profiles</p>
            </>
          ) : (
            <CustomEndpoint profile={profile} onPendingChange={setEndpointPending} />
          )}
        </div>
        <div>
          <FieldLabel htmlFor={modelId}>Default model</FieldLabel>
          <div className="relative">
            <select
              id={modelId}
              value={modelValue}
              disabled={modelDisabled}
              data-testid="default-model"
              onChange={(event) => {
                void setDefaultModel(profile.id, event.target.value);
              }}
              className="field cursor-pointer appearance-none pr-9 text-[13px] disabled:cursor-default disabled:text-text-3"
            >
              {modelOptions}
            </select>
            <ChevronDownIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-text-3"
            />
          </div>
          {models?.status === 'error' ? (
            <p className="mt-2 flex items-center gap-1.5 text-small text-failed">
              <CrossIcon aria-hidden className="size-3.5 shrink-0" />
              {models.message}
              <button
                type="button"
                className="link ml-1"
                onClick={() => {
                  void loadModels(profile.id);
                }}
              >
                Retry
              </button>
            </p>
          ) : cloudBacked ? (
            <p className="mt-2 text-small text-text-3">
              Models marked (cloud) run in Ollama’s cloud and need their own consent.
            </p>
          ) : null}
        </div>
      </div>

      {profile.locality === 'cloud' ? (
        <KeySection profile={profile} endpointPending={endpointPending} />
      ) : null}
      {origin === null ? null : <ConsentRow profile={profile} origin={origin} />}
      {showOllamaCloud ? (
        <ConsentRow
          profile={profile}
          origin={OLLAMA_CLOUD_ORIGIN}
          testId="consent-row-ollama-cloud"
          subject="cloud-backed models"
        />
      ) : null}

      <div className="mt-5 grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-5">
        <TestCard profile={profile} />
        <CalibrateCard profile={profile} />
      </div>
    </div>
  );
}

function CustomEndpoint({
  profile,
  onPendingChange,
}: {
  profile: ProviderProfile;
  /** Whether an edited endpoint is waiting to be saved. */
  onPendingChange: (pending: boolean) => void;
}) {
  const save = useProviders((state) => state.saveProfile);
  const [draft, setDraft] = useState(profile.baseUrl);
  const [saving, setSaving] = useState(false);
  const inputId = useId();
  const check = checkCustomBaseUrl(draft);
  const changed = draft.trim() !== profile.baseUrl;
  const originChanges = changed && check.ok && check.origin !== originOf(profile.baseUrl);
  useEffect(() => {
    onPendingChange(changed);
  }, [changed, onPendingChange]);
  return (
    <>
      <FieldLabel htmlFor={inputId}>Endpoint</FieldLabel>
      <div className="flex gap-2">
        <input
          id={inputId}
          className="field min-w-0 flex-1 text-[13px]"
          value={draft}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={changed && !check.ok ? true : undefined}
          data-testid="endpoint-input"
          onChange={(event) => {
            setDraft(event.target.value);
          }}
        />
        {changed ? (
          <Button
            size="sm"
            className="h-[34px]"
            busy={saving}
            disabled={!check.ok}
            onClick={() => {
              setSaving(true);
              save({
                id: profile.id,
                label: profile.label,
                adapter: profile.adapter,
                baseUrl: draft.trim(),
                defaultModel: profile.defaultModel,
              })
                .catch(() => undefined)
                .finally(() => {
                  setSaving(false);
                });
            }}
          >
            Save
          </Button>
        ) : null}
      </div>
      <p className={`mt-2 text-small ${changed && !check.ok ? 'text-failed' : 'text-text-3'}`}>
        {changed && !check.ok
          ? check.message
          : originChanges
            ? 'Another origin: the stored key is cleared and cloud use is asked again.'
            : 'OpenAI-compatible server. Loopback addresses are user-trusted endpoints.'}
      </p>
    </>
  );
}

function KeySection({
  profile,
  endpointPending,
}: {
  profile: ProviderProfile;
  /** An endpoint edit is not saved yet: a key now would be bound to the old origin. */
  endpointPending: boolean;
}) {
  const setKey = useProviders((state) => state.setKey);
  const removeKey = useProviders((state) => state.removeKey);
  const [replacing, setReplacing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const noteId = useId();
  const entering = !profile.keyStored || replacing;
  const session = profile.keyStorage === 'session';

  const submit = async () => {
    if (draft.trim() === '' || endpointPending) {
      return;
    }
    setBusy(true);
    // The engine stores the key only if this is still the profile's origin.
    const ok = await setKey(profile.id, draft.trim(), originOf(profile.baseUrl) ?? undefined);
    setBusy(false);
    // The key is not kept in the renderer once it was handed over.
    setDraft('');
    if (ok) {
      setReplacing(false);
    }
  };

  return (
    <div className="mt-5" data-testid="api-key">
      <FieldLabel htmlFor={entering ? inputId : undefined}>API key</FieldLabel>
      {entering ? (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <input
            id={inputId}
            type="password"
            className="field min-w-0 flex-1 text-[13px]"
            placeholder={`Paste your ${profile.label} API key`}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={noteId}
            value={draft}
            data-testid="api-key-input"
            onChange={(event) => {
              setDraft(event.target.value);
            }}
          />
          <Button
            type="submit"
            variant="secondary"
            busy={busy}
            disabled={draft.trim() === '' || endpointPending}
            data-testid="api-key-save"
          >
            Save key
          </Button>
          {replacing ? (
            <Button
              variant="ghost"
              onClick={() => {
                setReplacing(false);
                setDraft('');
              }}
            >
              Cancel
            </Button>
          ) : null}
        </form>
      ) : (
        <div className="flex gap-2">
          <div
            className="field flex min-w-0 flex-1 items-center gap-3 text-[13px]"
            data-testid="api-key-stored"
          >
            <span aria-hidden className="tracking-[0.15em] text-text-3">
              ••••••••••••••••
            </span>
            <span className="font-sans text-small text-text-2">
              {session ? 'key stored for this session' : 'key stored'}
            </span>
          </div>
          <Button
            onClick={() => {
              setReplacing(true);
            }}
            data-testid="api-key-replace"
          >
            Replace
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              void removeKey(profile.id);
            }}
            data-testid="api-key-remove"
          >
            Remove
          </Button>
        </div>
      )}
      <p id={noteId} className="mt-2 flex gap-2 text-small text-text-3">
        {entering && endpointPending ? (
          <>
            <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
            <span data-testid="api-key-endpoint-pending">
              Save the endpoint first: a key is bound to the origin it is entered for.
            </span>
          </>
        ) : entering ? (
          <span data-testid="subscription-note">{SUBSCRIPTION_NOTE}</span>
        ) : session ? (
          <>
            <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
            No OS keyring is available: the key is kept for this session only and is gone when
            Verdict quits.
          </>
        ) : (
          <>
            <LockIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            Stored in {keyringName(navigator.userAgent)}. Never written to Verdict&apos;s database,
            logs or exports.
          </>
        )}
      </p>
    </div>
  );
}

function ConsentRow({
  profile,
  origin,
  testId = 'consent-row',
  subject,
}: {
  profile: ProviderProfile;
  origin: string;
  testId?: string;
  /** What uses the origin when it is not the profile's endpoint (Ollama's cloud models). */
  subject?: string;
}) {
  const consent = useProviders((state) => state.consents[origin]);
  const review = useProviders((state) => state.reviewConsent);
  const revoke = useProviders((state) => state.revokeConsent);
  const loadModels = useProviders((state) => state.loadModels);
  const granted = consent?.granted === true;
  return (
    <div
      className="mt-5 flex items-center gap-4 rounded-card bg-bg-2 px-4 py-3.5"
      data-testid={testId}
    >
      <ShieldIcon aria-hidden className="size-[18px] shrink-0 text-warn" />
      <p className="min-w-0 flex-1 text-[13px] leading-5 text-text-2">
        {granted ? (
          <>
            Cloud consent given
            {consent.grantedAt === undefined
              ? ''
              : ` on ${DAY_FORMAT.format(consent.grantedAt)}`}{' '}
            for <code className="font-mono text-mono text-text">{hostOf(origin)}</code>. Redacted
            source excerpts, page text and logs are sent there.
          </>
        ) : (
          <>
            No cloud consent for <code className="font-mono text-mono text-text">{origin}</code>
            {subject === undefined ? '' : ` (${subject})`}. Verdict sends nothing there, not even a
            model list, until you allow it.
          </>
        )}
      </p>
      {granted ? (
        <div className="flex shrink-0 items-center gap-4">
          <button
            type="button"
            className="link text-[13px]"
            onClick={() => {
              review(profile.id, origin);
            }}
          >
            Review
          </button>
          <button
            type="button"
            className="danger-link text-[13px]"
            data-testid="consent-row-revoke"
            onClick={() => {
              void revoke(origin);
            }}
          >
            Revoke
          </button>
        </div>
      ) : (
        <Button
          size="sm"
          className="shrink-0"
          data-testid="consent-row-allow"
          onClick={() => {
            if (subject === undefined) {
              void loadModels(profile.id);
            } else {
              review(profile.id, origin);
            }
          }}
        >
          Review and allow
        </Button>
      )}
    </div>
  );
}

function ResultLine({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-[13px] leading-5 text-text-2">
      {ok ? (
        <CheckIcon
          aria-label="Passed"
          role="img"
          className="mt-0.5 size-4 shrink-0 text-passed"
          strokeWidth={2.2}
        />
      ) : (
        <CrossIcon
          aria-label="Failed"
          role="img"
          className="mt-0.5 size-4 shrink-0 text-failed"
          strokeWidth={2.2}
        />
      )}
      <span className={ok ? '' : 'text-failed'}>{children}</span>
    </p>
  );
}

function TestCard({ profile }: { profile: ProviderProfile }) {
  const test = useProviders((state) => state.tests[profile.id]);
  const run = useProviders((state) => state.testConnection);
  const needsKey = profile.locality === 'cloud' && !profile.keyStored;
  const resultKey = test?.status === 'ready' ? String(test.at ?? 0) : (test?.status ?? 'none');
  return (
    <div className="rounded-card border border-line p-4" data-testid="test-card">
      <Button
        size="sm"
        icon={<RefreshIcon />}
        busy={test?.status === 'loading'}
        disabled={needsKey}
        data-testid="test-connection"
        onClick={() => {
          void run(profile.id);
        }}
      >
        Test connection
      </Button>
      <div className="mt-3 min-h-10" aria-live="polite">
        <ViewTransition viewKey={resultKey}>
          {needsKey ? (
            <p className="text-[13px] leading-5 text-text-3">
              Add an API key to test this profile.
            </p>
          ) : test?.status === 'ready' ? (
            test.value.ok ? (
              <ResultLine ok>
                Connected · {String(Math.round(test.value.latencyMs))} ms ·{' '}
                {test.value.modelAvailable ? 'model available' : 'model not found'}
              </ResultLine>
            ) : (
              <ResultLine ok={false}>{test.value.message}</ResultLine>
            )
          ) : test?.status === 'loading' ? (
            <p className="text-[13px] leading-5 text-text-3">Connecting…</p>
          ) : (
            <p className="text-[13px] leading-5 text-text-3">Not tested yet.</p>
          )}
        </ViewTransition>
      </div>
    </div>
  );
}

function CalibrateCard({ profile }: { profile: ProviderProfile }) {
  const roles = useProviders((state) => state.roles);
  const model =
    (roles.planner?.profileId === profile.id ? roles.planner.model : undefined) ??
    (roles.analyzer?.profileId === profile.id ? roles.analyzer.model : undefined) ??
    profile.defaultModel ??
    '';
  const entry = useProviders((state) => state.calibrations[calibrationKey(profile.id, model)]);
  const recalibrate = useProviders((state) => state.recalibrate);
  const needsKey = profile.locality === 'cloud' && !profile.keyStored;
  const value = entry?.status === 'ready' ? entry.value : null;
  const resultKey =
    entry?.status === 'ready' ? String(value?.measuredAt ?? 0) : (entry?.status ?? 'none');
  return (
    <div className="rounded-card border border-line p-4" data-testid="calibrate-card">
      <Button
        size="sm"
        icon={<RefreshIcon />}
        busy={entry?.status === 'loading'}
        disabled={model === '' || needsKey}
        data-testid="recalibrate"
        onClick={() => {
          void recalibrate(profile.id, model);
        }}
      >
        Recalibrate
      </Button>
      <div className="mt-3 min-h-10" aria-live="polite">
        <ViewTransition viewKey={resultKey}>
          {model === '' ? (
            <p className="text-[13px] leading-5 text-text-3">Choose a model first.</p>
          ) : entry?.status === 'error' ? (
            <ResultLine ok={false}>{entry.message}</ResultLine>
          ) : entry?.status === 'loading' ? (
            <p className="text-[13px] leading-5 text-text-3">
              Measuring <span className="font-mono text-mono">{model}</span>…
            </p>
          ) : value === null ? (
            <p className="text-[13px] leading-5 text-text-3">
              Not calibrated yet for <span className="font-mono text-mono">{model}</span>.
            </p>
          ) : (
            <p className="text-[13px] leading-5 text-text-2" data-testid="calibration-result">
              {tokensPerSecText(value.tokensPerSec)} measured{' '}
              {SHORT_DAY_FORMAT.format(value.measuredAt)}
              {value.estimated ? ' (estimated)' : ''}
              {value.estimatedTests.quick === undefined
                ? ''
                : ` · Quick ${estimateLine(value.estimatedTests.quick).replace(' on this machine', '')}`}
              {value.estimatedTests.standard === undefined
                ? ''
                : `, Standard ${estimateLine(value.estimatedTests.standard).replace(' on this machine', '')}`}
            </p>
          )}
        </ViewTransition>
      </div>
    </div>
  );
}

function NewProfileEditor({ onDone }: { onDone: (saved: ProviderProfile | null) => void }) {
  const save = useProviders((state) => state.saveProfile);
  const [label, setLabel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelId = useId();
  const urlId = useId();
  const check = checkCustomBaseUrl(baseUrl);
  const touched = baseUrl.trim() !== '';
  return (
    <form
      data-testid="new-profile"
      onSubmit={(event) => {
        event.preventDefault();
        if (!check.ok) {
          return;
        }
        setBusy(true);
        setError(null);
        save({ label, adapter: 'openai-compatible', baseUrl: baseUrl.trim() })
          .then((saved) => {
            onDone(saved);
          })
          .catch((reason: unknown) => {
            setError(reason instanceof Error ? reason.message : 'The profile was not saved.');
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <h3 className="text-[18px] leading-6 font-semibold">New OpenAI-compatible profile</h3>
      <p className="mt-1 text-text-2">
        Any server that implements the Chat Completions API: a local gateway or a hosted endpoint.
      </p>
      <div className="mt-5 grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-x-5 gap-y-4">
        <div>
          <FieldLabel htmlFor={labelId}>Name</FieldLabel>
          <input
            id={labelId}
            className="field font-sans text-[13px]"
            placeholder="Team gateway"
            value={label}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
          />
        </div>
        <div>
          <FieldLabel htmlFor={urlId}>Base URL</FieldLabel>
          <input
            id={urlId}
            className="field text-[13px]"
            placeholder="http://localhost:4000/v1"
            spellCheck={false}
            autoComplete="off"
            value={baseUrl}
            aria-invalid={touched && !check.ok ? true : undefined}
            data-testid="new-profile-url"
            onChange={(event) => {
              setBaseUrl(event.target.value);
            }}
          />
          <p
            className={`mt-2 text-small ${touched && !check.ok ? 'text-failed' : 'text-text-3'}`}
            data-testid="new-profile-check"
          >
            {!touched
              ? 'Loopback addresses are user-trusted endpoints; others need https, a key and consent.'
              : !check.ok
                ? check.message
                : check.locality === 'user-trusted'
                  ? 'Loopback: a user-trusted endpoint. No consent is asked.'
                  : 'Not on this machine: a cloud provider. It needs an API key and consent.'}
          </p>
        </div>
      </div>
      {error === null ? null : (
        <p role="alert" className="mt-4 text-small text-failed">
          {error}
        </p>
      )}
      <div className="mt-6 flex gap-2">
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={!check.ok}
          data-testid="new-profile-save"
        >
          Save profile
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            onDone(null);
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
