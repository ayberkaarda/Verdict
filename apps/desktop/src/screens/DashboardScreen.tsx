import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { RunRefusedError, canStartRun, errorMessage, startRun, useBackend } from '../app/backend';
import { useNav } from '../app/nav';
import { type RoleView, plannerCalibration, useRoleViews } from '../app/provider-views';
import { Button } from '../components/Button';
import {
  CheckIcon,
  DashIcon,
  FolderIcon,
  LinkIcon,
  PlayIcon,
  ShieldIcon,
  SlashCircleIcon,
  WarningIcon,
} from '../components/icons';
import { HostToolsPanel, LaunchSwitch, NodeMissingAlert } from '../components/ManagedLaunch';
import { Panel, SectionLabel, StatusChip } from '../components/primitives';
import { ProbeAuthorisationDialog } from '../components/ProbeAuthorisationDialog';
import { ProbeNote, WhoIsAskedPanel } from '../components/ProbeNote';
import { ConnectionDot, LocalityBadge, TONE_TEXT } from '../components/ProviderBadges';
import { ScoreRing } from '../components/ScoreRing';
import { WorkspaceTrustDialog } from '../components/WorkspaceTrustDialog';
import { useAuditConsent } from '../engine/audit-store';
import type {
  ProbeAuthorisationRequest,
  RunMode,
  RunTarget,
  WorkspaceTrustStatus,
} from '../engine/run-events';
import { countTests, elapsedMs, folderName } from '../engine/run-state';
import { nodeFound, useProvisioning } from '../engine/provisioning-store';
import { calibrationKey, useProviders } from '../engine/providers-store';
import { type RecentProject, runStore, useRunStore } from '../engine/run-store';
import { checkAttachUrl } from '../ui/attach-url';
import { clock, relativeDay, runDuration, runLabel, startedLabel } from '../ui/format';
import { MODES, type ModeInfo, modeInfo } from '../ui/modes';
import { acceptsPromptAnswer } from '../ui/probe-answer';
import { attachHostLine, preRunRequest, probeHost, probeNoteCase } from '../ui/probes';
import { ROLE_INFO, estimateLine, hostOf, modeEstimate, tokensPerSecText } from '../ui/providers';
import { BAND_FILL, scoreBand } from '../ui/status-style';
import { useNow } from '../ui/use-now';
import { useResource } from '../ui/use-resource';
import { Presence } from '../motion/Presence';

interface TrustPrompt {
  status: WorkspaceTrustStatus;
  open: boolean;
  busy: boolean;
  error: string | null;
}

/**
 * The pre-run probe question of a Deep attach run (SPEC §4.6): bound to the URL it was asked for.
 * A preview asks nothing and starts nothing.
 */
interface ProbePrompt {
  /** Identity: an answer is accepted only from the prompt that is open now. */
  id: number;
  url: string;
  request: ProbeAuthorisationRequest;
  open: boolean;
  preview: boolean;
  busy: 'authorise' | 'decline' | null;
  error: string | null;
}

const DEFAULT_ATTACH_URL = 'http://localhost:5173';

export function DashboardScreen() {
  const backend = useBackend();
  const go = useNav((state) => state.go);
  const selectProject = useNav((state) => state.selectProject);
  const chosenPath = useNav((state) => state.projectPath);
  const projects = useRunStore((state) => state.projects);
  const runLive = useRunStore((state) => state.current?.status === 'running');
  const project: RecentProject | undefined =
    chosenPath === null
      ? projects[0]
      : (projects.find((entry) => entry.path === chosenPath) ?? {
          path: chosenPath,
          name: folderName(chosenPath),
          trusted: null,
        });

  const hasPlanner = useProviders((state) => state.roles.planner !== null);
  const calibration = useProviders(plannerCalibration);

  const [mode, setMode] = useState<RunMode>('quick');
  const selectedMode = modeInfo(mode);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trust, setTrust] = useState<TrustPrompt | null>(null);
  const attachInput = useRef<HTMLInputElement>(null);
  // The attach URL is shared by the attach panel, the run line and the probe note. Run Verdict
  // launches the project unless the attach field was chosen (or there is no project).
  const [attachUrl, setAttachUrl] = useState(DEFAULT_ATTACH_URL);
  const [attachChosen, setAttachChosen] = useState(false);
  const [services, setServices] = useState<readonly string[]>([]);
  const [probe, setProbeState] = useState<ProbePrompt | null>(null);
  // The prompt that is open now, read synchronously by the answer handlers: a click on a dialog
  // that is already fading out (or on an older prompt) starts nothing.
  const probeRef = useRef<ProbePrompt | null>(null);
  const nextPromptId = useRef(1);
  const setProbe = useCallback(
    (next: ProbePrompt | null | ((prev: ProbePrompt | null) => ProbePrompt | null)) => {
      const value = typeof next === 'function' ? next(probeRef.current) : next;
      probeRef.current = value;
      setProbeState(value);
    },
    [],
  );
  // An attach run started from a prefill belongs to the run's own project, or to none: never to
  // whichever project the Dashboard happens to show. `null` uses the selected project.
  const [attachProject, setAttachProject] = useState<{ path: string | null } | null>(null);
  // Node.js on this computer (SPEC §1.2): the last check, and a managed start the engine refused
  // for `node_missing` (kept until a later check finds Node.js).
  const provStatus = useProvisioning((state) => state.status);
  const provChecking = useProvisioning((state) => state.check === 'checking');
  const refreshProvisioning = useProvisioning((state) => state.refresh);
  const openSetup = useProvisioning((state) => state.openSetup);
  const [refusedAt, setRefusedAt] = useState<number | null>(null);
  const launchUrlInput = useRef<HTMLInputElement>(null);
  const nodeRefused =
    refusedAt !== null &&
    (provStatus === null || provStatus.checkedAt <= refusedAt || !nodeFound(provStatus));
  const nodeMissing = nodeRefused || (provStatus !== null && !nodeFound(provStatus));
  /** A refused managed start shows the way to attach mode instead of an error line. */
  const takeNodeRefusal = useCallback(
    (failure: unknown): boolean => {
      if (!(failure instanceof RunRefusedError) || failure.code !== 'node_missing') {
        return false;
      }
      setRefusedAt(provStatus?.checkedAt ?? 0);
      void refreshProvisioning();
      return true;
    },
    [provStatus, refreshProvisioning],
  );
  const notLive = () => {
    if (canStartRun()) {
      return true;
    }
    setError('A run is in progress. Open it or cancel it before starting another.');
    return false;
  };

  // Ask the engine for the trust state of the chosen folder, so the card shows it before a run.
  const projectPath = project?.path;
  useEffect(() => {
    if (projectPath === undefined) {
      return undefined;
    }
    let live = true;
    setServices([]);
    backend.trustStatus(projectPath).then(
      (status) => {
        if (live) {
          runStore()
            .getState()
            .setProjectTrust(projectPath, status.state === 'trusted');
          setServices(status.launchPlan?.services.map((service) => service.name) ?? []);
        }
      },
      () => {
        // The card keeps its last known state; the run button asks again.
      },
    );
    return () => {
      live = false;
    };
  }, [backend, projectPath]);

  // "Authorise on the next run" opens the Dashboard with Deep and the origin to ask about.
  const takePrefill = useNav((state) => state.takeDashboardPrefill);
  useEffect(() => {
    const prefill = takePrefill();
    if (prefill === null) {
      return;
    }
    setMode(prefill.mode);
    if (prefill.projectPath !== null) {
      selectProject(prefill.projectPath);
    }
    setAttachUrl(prefill.attachUrl);
    setAttachChosen(true);
    setAttachProject({ path: prefill.projectPath });
  }, [takePrefill, selectProject]);

  // Every launch goes through `startRun`, which refuses while a run is live or another start is
  // in flight (a synchronous lock), whichever entry point asked.
  const launch = useCallback(
    async (target: RunTarget, probes: { authorised?: string[]; declined?: string[] } = {}) => {
      setError(null);
      await startRun(
        backend,
        {
          target,
          mode,
          ...(probes.authorised === undefined ? {} : { probeOrigins: probes.authorised }),
        },
        probes.declined === undefined ? {} : { probeDeclined: probes.declined },
      );
      go('run');
    },
    [backend, go, mode],
  );

  const attachTarget = useCallback(
    (url: string): RunTarget => {
      const folder = attachProject === null ? projectPath : (attachProject.path ?? undefined);
      return folder === undefined
        ? { kind: 'attach', url }
        : { kind: 'attach', url, projectPath: folder };
    },
    [attachProject, projectPath],
  );

  // A Deep run attached to a loopback app asks first whether to probe it; the answer becomes
  // `probeOrigins` for that run only. Every other attach starts at once.
  const startAttach = useCallback(
    async (url: string) => {
      if (!notLive()) {
        return;
      }
      const host = probeHost(url);
      if (mode === 'deep' && host.kind === 'loopback') {
        setProbe({
          id: nextPromptId.current++,
          url,
          request: preRunRequest(host.origin),
          open: true,
          preview: false,
          busy: null,
          error: null,
        });
        return;
      }
      await launch(attachTarget(url));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- notLive only reads the store
    [attachTarget, launch, mode],
  );

  /**
   * The pre-run answer, bound to the prompt that showed it: only the prompt open now may start a
   * run, and the run gets that prompt's URL and origin, never the field's current text.
   * Authorise sends `probeOrigins`; Not this run keeps a run-scoped decline for the origin.
   */
  const answerProbe = async (id: number, authorise: boolean) => {
    const prompt = probeRef.current;
    if (prompt === null || !acceptsPromptAnswer(prompt, id)) {
      return;
    }
    if (prompt.preview) {
      setProbe({ ...prompt, open: false });
      return;
    }
    const { url, request } = prompt;
    setProbe({ ...prompt, busy: authorise ? 'authorise' : 'decline', error: null });
    try {
      await launch(
        attachTarget(url),
        authorise ? { authorised: [request.origin] } : { declined: [request.origin] },
      );
      setProbe((prev) => (prev?.id === id ? { ...prev, open: false, busy: null } : prev));
    } catch (failure) {
      setProbe((prev) =>
        prev?.id === id ? { ...prev, busy: null, error: errorMessage(failure) } : prev,
      );
    }
  };

  const runManaged = useCallback(async () => {
    if (projectPath === undefined || starting || !notLive()) {
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const status = await backend.trustStatus(projectPath);
      runStore()
        .getState()
        .setProjectTrust(projectPath, status.state === 'trusted');
      if (status.state === 'trusted') {
        // Launch the folder whose trust was checked, not whatever the path points at later.
        await launch({ kind: 'managed', projectPath: status.canonicalPath });
      } else {
        setTrust({ status, open: true, busy: false, error: null });
      }
    } catch (failure) {
      if (!takeNodeRefusal(failure)) {
        setError(errorMessage(failure));
      }
    } finally {
      setStarting(false);
    }
  }, [backend, launch, projectPath, starting, takeNodeRefusal]);

  const trustAndLaunch = async () => {
    if (trust === null) {
      return;
    }
    const path = projectPath ?? trust.status.canonicalPath;
    setTrust({ ...trust, busy: true, error: null });
    try {
      const fresh = await backend.trust(trust.status);
      runStore()
        .getState()
        .setProjectTrust(path, fresh.state === 'trusted');
      if (fresh.state !== 'trusted' || fresh.canonicalPath !== trust.status.canonicalPath) {
        // The folder changed while the prompt was open: show what it looks like now.
        setTrust({
          status: fresh,
          open: true,
          busy: false,
          error: 'The folder changed since this prompt opened. Review it again.',
        });
        return;
      }
      setTrust((prev) => (prev === null ? null : { ...prev, open: false, busy: false }));
      // Bound to the canonical folder the prompt showed and the engine just granted.
      await launch({ kind: 'managed', projectPath: trust.status.canonicalPath });
    } catch (failure) {
      if (takeNodeRefusal(failure)) {
        setTrust((prev) => (prev === null ? null : { ...prev, open: false, busy: false }));
        return;
      }
      setTrust((prev) =>
        prev === null ? null : { ...prev, busy: false, error: errorMessage(failure) },
      );
    }
  };

  // Ctrl+Enter runs Verdict from anywhere on the Dashboard, unless a dialog holds the keyboard
  // (the trust prompt or the dependency-audit consent).
  const auditOpen = useAuditConsent((state) => state.open);
  const useAttach = attachChosen || project === undefined;
  // Without Node.js a managed launch is refused: Run waits for attach mode.
  const managedBlocked = nodeMissing && !useAttach;
  const runSelected = useCallback(async () => {
    if (!notLive()) {
      return;
    }
    if (!useAttach) {
      if (!managedBlocked) {
        await runManaged();
      }
      return;
    }
    const checked = checkAttachUrl(attachUrl);
    if (!checked.ok) {
      setError(checked.reason);
      return;
    }
    try {
      await startAttach(checked.url);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, [attachUrl, managedBlocked, runManaged, startAttach, useAttach]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === 'Enter' &&
        (event.ctrlKey || event.metaKey) &&
        trust?.open !== true &&
        probe?.open !== true &&
        !auditOpen
      ) {
        event.preventDefault();
        void runSelected();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [runSelected, trust?.open, probe?.open, auditOpen]);

  const pickFolder = async () => {
    setError(null);
    try {
      const path = await backend.pickFolder();
      if (path !== null) {
        runStore().getState().rememberProject(path);
        selectProject(path);
        setAttachChosen(false);
        setAttachProject(null);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const chooseAttach = (focus: boolean) => {
    setAttachChosen(true);
    setAttachProject(null);
    setError(null);
    if (focus) {
      // After the switch has rendered the URL field.
      setTimeout(() => {
        launchUrlInput.current?.focus();
      }, 0);
    }
  };

  const others = projects.filter((entry) => entry.path !== project?.path);
  const canRun = (project !== undefined || useAttach) && !runLive && !managedBlocked;
  const note = probeNoteCase(
    mode,
    useAttach ? { kind: 'attach', url: attachUrl.trim() } : { kind: 'managed', services },
  );

  return (
    <div className="px-6 pt-12 pb-14" data-testid="dashboard">
      <div className="mx-auto flex max-w-[1120px] flex-wrap gap-10">
        <div className="min-w-0 flex-[1_1_560px]">
          <h1 className="text-[24px] leading-[30px] font-semibold tracking-[-0.01em]">New run</h1>
          <p className="mt-2 max-w-[58ch] text-[14px] leading-[22px] text-text-2">
            Verdict starts the project, explores it in a real browser, runs smoke tests and tells
            you what is broken.
          </p>

          <section aria-labelledby="project-label" className="mt-10">
            <div className="flex items-center justify-between">
              <SectionLabel id="project-label">Project</SectionLabel>
              <Button
                variant="ghost"
                size="sm"
                icon={<FolderIcon />}
                className="-mr-2.5"
                onClick={() => {
                  void pickFolder();
                }}
                data-testid="choose-folder"
              >
                Choose folder…
              </Button>
            </div>
            <div className="mt-3">
              {project === undefined ? (
                <EmptyProject
                  onPick={() => {
                    void pickFolder();
                  }}
                />
              ) : (
                <ProjectCard project={project}>
                  <Presence show={nodeMissing}>
                    <LaunchSwitch
                      attach={useAttach}
                      url={attachUrl}
                      inputRef={launchUrlInput}
                      onManaged={() => {
                        setAttachChosen(false);
                        setAttachProject(null);
                      }}
                      onAttach={() => {
                        chooseAttach(true);
                      }}
                      onUrl={(value) => {
                        setAttachUrl(value);
                        setAttachChosen(true);
                      }}
                    />
                  </Presence>
                </ProjectCard>
              )}
            </div>
          </section>

          <section aria-labelledby="mode-label" className="mt-10">
            <div className="flex items-center justify-between gap-4">
              <SectionLabel id="mode-label">Mode</SectionLabel>
              <CalibrationNote />
            </div>
            <div
              role="radiogroup"
              aria-labelledby="mode-label"
              className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-4"
            >
              {MODES.map((info) => (
                <ModeCard
                  key={info.mode}
                  info={info}
                  planner={hasPlanner}
                  estimate={hasPlanner ? modeEstimate(calibration, info.mode) : undefined}
                  selected={mode === info.mode}
                  onSelect={() => {
                    setMode(info.mode);
                  }}
                />
              ))}
            </div>
            <Presence show={mode !== 'quick' && project !== undefined}>
              {project === undefined ? null : (
                <AuditOptIn path={project.path} name={project.name} />
              )}
            </Presence>
          </section>

          <Presence show={managedBlocked} className="mt-8">
            {project === undefined ? null : (
              <NodeMissingAlert
                refused={nodeRefused}
                projectName={project.name}
                status={provStatus}
                checking={provChecking}
                onUseAttach={() => {
                  chooseAttach(true);
                }}
                onCheck={() => {
                  void refreshProvisioning();
                }}
              />
            )}
          </Presence>

          <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-3">
            <Button
              variant="primary"
              size="lg"
              icon={<PlayIcon />}
              busy={starting}
              disabled={!canRun}
              onClick={() => {
                void runSelected();
              }}
              data-testid="run-verdict"
            >
              Run Verdict
            </Button>
            <div className="min-w-0">
              {runLive ? (
                <>
                  <p className="font-semibold text-text">A run is in progress</p>
                  <p className="text-text-2">
                    <button
                      type="button"
                      className="link"
                      onClick={() => {
                        go('run');
                      }}
                    >
                      Open it
                    </button>{' '}
                    or cancel it before starting another.
                  </p>
                </>
              ) : useAttach ? (
                <>
                  <p className="font-semibold text-text" data-testid="run-mode-line">
                    {selectedMode.label} · attach to {attachUrl.trim()}
                  </p>
                  <p className="text-text-2">
                    {mode === 'deep'
                      ? selectedMode.adds
                      : selectedMode.adaptiveRounds === 0
                        ? 'First results in about 30 s'
                        : hasPlanner
                          ? selectedMode.adds.replace(/\.$/, '')
                          : 'No Planner model: adaptive rounds are skipped'}
                    {project === undefined ? null : (
                      <>
                        {' '}
                        ·{' '}
                        <button
                          type="button"
                          className="link"
                          onClick={() => {
                            setAttachChosen(false);
                            setAttachProject(null);
                          }}
                          data-testid="use-managed"
                        >
                          Launch {project.name} instead
                        </button>
                      </>
                    )}
                  </p>
                </>
              ) : (
                <>
                  <p className="font-semibold text-text" data-testid="run-mode-line">
                    {selectedMode.label} · managed launch of {project.name}
                  </p>
                  <p className="text-text-2" id="run-blocked-why">
                    {managedBlocked
                      ? 'Unavailable until Node.js is found. Attach mode works now.'
                      : selectedMode.adaptiveRounds === 0
                        ? 'First results in about 30 s'
                        : hasPlanner
                          ? selectedMode.adds.replace(/\.$/, '')
                          : 'No Planner model: adaptive rounds are skipped'}{' '}
                    · <kbd className="font-mono text-mono text-text-2">Ctrl+Enter</kbd>
                  </p>
                </>
              )}
            </div>
          </div>
          {error === null ? null : (
            <p role="alert" className="mt-4 text-small text-failed">
              {error}
            </p>
          )}
          <ProbeNote
            note={note}
            onPreview={
              note.kind === 'attach'
                ? () => {
                    setProbe({
                      id: nextPromptId.current++,
                      url: note.url,
                      request: preRunRequest(note.origin),
                      open: true,
                      preview: true,
                      busy: null,
                      error: null,
                    });
                  }
                : undefined
            }
          />
        </div>

        <aside className="flex min-w-0 flex-[0_1_320px] flex-col gap-5" aria-label="Side panel">
          <Presence
            show={provStatus !== null && (nodeMissing || provStatus.browser.state !== 'installed')}
          >
            {provStatus === null ? null : (
              <HostToolsPanel status={provStatus} onSetUp={openSetup} />
            )}
          </Presence>
          <ModelsPanel />
          <RecentProjects
            projects={others}
            onSelect={(path) => {
              selectProject(path);
              setAttachChosen(false);
              setAttachProject(null);
            }}
          />
          <AttachPanel
            inputRef={attachInput}
            disabled={runLive}
            value={attachUrl}
            onChange={(value) => {
              // Typing chooses the attach URL as the target; focus or Tab alone does not.
              setAttachUrl(value);
              setAttachChosen(true);
            }}
            onAttach={async (url) => {
              setAttachChosen(true);
              await startAttach(url);
            }}
          />
          {mode === 'deep' ? <WhoIsAskedPanel /> : null}
        </aside>
      </div>

      <ProbeAuthorisationDialog
        open={probe?.open === true}
        variant="pre_run"
        request={probe?.request ?? null}
        dismissible={probe?.busy === null}
        busy={probe?.busy ?? null}
        error={probe?.error ?? null}
        onAuthorise={() => {
          if (probe !== null) void answerProbe(probe.id, true);
        }}
        onDecline={() => {
          if (probe !== null) void answerProbe(probe.id, false);
        }}
        onClose={() => {
          // Dismissed without an answer: nothing starts.
          setProbe((prev) => (prev?.busy !== null ? prev : { ...prev, open: false }));
        }}
      />
      <WorkspaceTrustDialog
        status={trust?.status ?? null}
        open={trust?.open === true}
        busy={trust?.busy === true}
        error={trust?.error ?? null}
        onTrust={() => {
          void trustAndLaunch();
        }}
        onCancel={() => {
          setTrust((prev) => (prev === null ? null : { ...prev, open: false }));
        }}
        onAttachInstead={() => {
          setTrust((prev) => (prev === null ? null : { ...prev, open: false }));
          // After the dialog has returned focus, move it to the attach field.
          setTimeout(() => {
            attachInput.current?.focus();
          }, 0);
        }}
      />
    </div>
  );
}

/**
 * The dependency audit of the selected project, beside the Standard and Deep cards: whether it is
 * on, and the way to the consent dialog when it is not (DESIGN.md "Dependency audit consent").
 */
function AuditOptIn({ path, name }: { path: string; name: string }) {
  const backend = useBackend();
  const version = useAuditConsent((state) => state.version);
  const ask = useAuditConsent((state) => state.ask);
  const [status] = useResource(`audit:${path}:${String(version)}`, () => backend.auditStatus(path));
  // Only an answer for this folder and consent version is shown: never the previous project's
  // while a new one loads, and never a cached answer after a failed refresh.
  const info = status.status === 'ready' ? status.data : undefined;
  const open = () => {
    void ask(backend, path, name);
  };
  let tone: 'passed' | 'warn' | 'muted' = 'muted';
  let text = 'Checking the dependency audit…';
  let action: string | null = null;
  if (info !== undefined) {
    if (!info.trusted) {
      text = 'Dependency audit runs only in a trusted workspace';
    } else if (!info.supported) {
      text = `Dependency audit: ${info.packageManager ?? 'this package manager'} has no supported audit`;
    } else if (info.consented && info.registry !== null) {
      tone = 'passed';
      text = `Dependency audit on · via ${hostOf(info.registry.origin)}`;
    } else if (info.consent !== null) {
      tone = 'warn';
      text = 'Dependency audit: the registry changed since you allowed it';
      action = 'Review…';
    } else {
      text = 'Dependency audit off · nothing is sent';
      action = 'Enable dependency audit…';
    }
  } else if (status.status === 'error') {
    tone = 'warn';
    text = `The dependency audit status could not be read: ${status.message}`;
  }
  const Icon = tone === 'passed' ? CheckIcon : tone === 'warn' ? WarningIcon : DashIcon;
  return (
    <div
      className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-card border border-line bg-bg-1 px-4 py-2.5"
      data-testid="audit-opt-in"
    >
      <p className="flex min-w-0 items-center gap-2.5 text-text-2">
        <span
          className={`status-colour flex items-center gap-1.5 ${tone === 'passed' ? 'text-passed' : tone === 'warn' ? 'text-warn' : 'text-text-2'}`}
        >
          <Icon aria-hidden className="size-3.5 shrink-0" strokeWidth={2.2} />
          {text}
        </span>
      </p>
      {action === null ? null : (
        <Button variant="secondary" size="sm" onClick={open} data-testid="audit-opt-in-open">
          {action}
        </Button>
      )}
    </div>
  );
}

function EmptyProject({ onPick }: { onPick: () => void }) {
  return (
    <div className="flex flex-col items-center rounded-panel border border-dashed border-line-2 px-6 py-10 text-center">
      <div className="grid size-11 place-items-center rounded-card bg-bg-2 text-text-3">
        <FolderIcon className="size-5" />
      </div>
      <p className="mt-4 font-semibold text-text">No project yet</p>
      <p className="mt-1 max-w-[44ch] text-text-2">
        Choose the folder of a web app to launch and test it, or attach to one that is already
        running.
      </p>
      <Button variant="secondary" className="mt-5" icon={<FolderIcon />} onClick={onPick}>
        Choose folder…
      </Button>
    </div>
  );
}

function TrustState({ trusted }: { trusted: boolean | null }) {
  if (trusted === true) {
    return (
      <span className="flex items-center gap-2 text-text-2">
        <ShieldIcon className="size-4 text-passed" />
        Trusted for managed launch
      </span>
    );
  }
  if (trusted === false) {
    return (
      <span className="flex items-center gap-2 text-warn">
        <ShieldIcon className="size-4" />
        Not trusted · asks before launch
      </span>
    );
  }
  return (
    <span className="flex items-center gap-2 text-text-3">
      <ShieldIcon className="size-4" />
      Trust not checked
    </span>
  );
}

function ProjectCard({ project, children }: { project: RecentProject; children?: ReactNode }) {
  const openHistoryRun = useNav((state) => state.openHistoryRun);
  const record = useRunStore((state) =>
    project.lastRun === undefined
      ? undefined
      : state.history.find((run) => run.runId === project.lastRun?.runId),
  );
  const now = useNow(false);
  const failed = record === undefined ? 0 : countTests(record.tests).failed;

  return (
    <div className="rounded-panel border border-line bg-bg-1" data-testid="project-card">
      <div className="flex items-center gap-4 px-5 py-5">
        <div className="grid size-12 shrink-0 place-items-center rounded-card bg-bg-3 text-text-2">
          <FolderIcon className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[18px] leading-6 font-semibold">{project.name}</p>
          <p className="mt-0.5 truncate font-mono text-mono text-text-3">{project.path}</p>
        </div>
        <div className="shrink-0">
          <TrustState trusted={project.trusted} />
        </div>
      </div>
      {project.lastRun === undefined ? (
        <div className="border-t border-line px-5 py-3.5 text-text-3">
          No runs yet for this folder.
        </div>
      ) : (
        <div className="flex items-center gap-4 border-t border-line px-5 py-3.5">
          <ScoreRing score={project.lastRun.score} size={40} />
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold text-text">
                Last run {runLabel(project.lastRun.runId)}
              </span>
              <span className="text-text-3">
                {startedLabel(project.lastRun.at, now).toLowerCase()} ·{' '}
                {MODES.find((entry) => entry.mode === project.lastRun?.mode)?.label}
              </span>
              {failed > 0 ? <StatusChip status="failed">{String(failed)} failed</StatusChip> : null}
            </p>
            {record === undefined ? null : (
              <p className="mt-0.5 text-text-2">
                Run took {runDuration(elapsedMs(record, 0))} · {String(record.tests.length)} tests ·{' '}
                {String(record.pages.length)} pages
              </p>
            )}
          </div>
          {record === undefined ? null : (
            <button
              type="button"
              className="link shrink-0"
              onClick={() => {
                openHistoryRun(record.runId);
              }}
            >
              Open report
            </button>
          )}
        </div>
      )}
      {children}
    </div>
  );
}

function ModeCard({
  info,
  selected,
  onSelect,
  planner,
  estimate,
}: {
  info: ModeInfo;
  selected: boolean;
  onSelect: () => void;
  /** Whether the Planner role has a model. */
  planner: boolean;
  /** Calibrated generated-test estimate on this machine (SPEC §3.5). */
  estimate: number | undefined;
}) {
  const disabled = !info.available;
  return (
    <div
      role="radio"
      aria-checked={selected}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      onClick={() => {
        if (!disabled) {
          onSelect();
        }
      }}
      onKeyDown={(event) => {
        if (!disabled && (event.key === ' ' || event.key === 'Enter')) {
          event.preventDefault();
          onSelect();
        }
      }}
      className={`choice-card flex flex-col rounded-panel border px-5 pt-4 pb-5 ${
        selected ? 'border-accent bg-accent/7' : 'border-line bg-bg-1'
      } ${disabled ? 'cursor-default' : ''}`}
      data-testid={`mode-${info.mode}`}
    >
      <div className="flex items-center justify-between">
        <span className={`text-[15px] font-semibold ${disabled ? 'text-text-2' : 'text-text'}`}>
          {info.label}
        </span>
        {disabled ? (
          <span className="rounded-chip bg-bg-3 px-1.5 py-0.5 text-label font-semibold tracking-[0.04em] text-text-3 uppercase">
            Later
          </span>
        ) : (
          <span
            aria-hidden
            className={`grid size-[18px] place-items-center rounded-full border-2 ${selected ? 'border-accent' : 'border-line-2'}`}
          >
            {selected ? <span className="size-2 rounded-full bg-accent" /> : null}
          </span>
        )}
      </div>
      <p className={`mt-3 flex items-baseline gap-1.5 ${disabled ? 'text-text-3' : 'text-text'}`}>
        <span className="text-[26px] leading-8 font-semibold tracking-[-0.01em] tabular-nums">
          {clock(info.totalMs).replace(/:00$/, '')} min
        </span>
        <span className="text-small text-text-3">budget</span>
      </p>
      <ul className={`mt-3 mb-4 space-y-1 ${disabled ? 'text-text-3' : 'text-text-2'}`}>
        <li data-testid={`mode-${info.mode}-estimate`}>
          {estimate === undefined ? (
            `up to ${String(info.maxTests)} tests`
          ) : (
            <span
              className={disabled ? '' : 'text-text'}
              title={`Calibrated estimate; the mode caps at ${String(info.maxTests)} tests`}
            >
              {estimateLine(estimate)}
            </span>
          )}
        </li>
        <li>{planner ? `up to ${String(info.llmCalls)} model calls` : 'no model calls'}</li>
      </ul>
      <AdaptiveRow info={info} selected={selected} planner={planner} />
    </div>
  );
}

/** "Adaptive rounds ▬▬ 2 … + SAST": one pip per round under a hairline (DESIGN.md). */
function AdaptiveRow({
  info,
  selected,
  planner,
}: {
  info: ModeInfo;
  selected: boolean;
  planner: boolean;
}) {
  const rounds = info.adaptiveRounds;
  return (
    <div
      className="mt-auto border-t border-line pt-3.5 text-small"
      data-testid={`mode-${info.mode}-adaptive`}
    >
      <p className="flex items-center gap-2">
        <span className="whitespace-nowrap text-text-2">Adaptive rounds</span>
        {rounds === 0 ? (
          <span className="font-semibold text-text">none</span>
        ) : (
          <span
            className="flex items-center gap-2"
            aria-label={`${String(rounds)} adaptive rounds`}
          >
            <span aria-hidden className="flex gap-1">
              {Array.from({ length: rounds }, (_, index) => (
                <span
                  key={index}
                  className={`status-dot h-1 rounded-full ${rounds > 3 ? 'w-2.5' : 'w-3.5'} ${selected ? 'bg-accent' : 'bg-line-2'}`}
                />
              ))}
            </span>
            <span className="font-semibold text-text tabular-nums">{String(rounds)}</span>
          </span>
        )}
      </p>
      <p className="mt-1 text-text-3">
        {info.addOns}
        {rounds > 0 && !planner ? ' · rounds need a Planner model' : ''}
      </p>
    </div>
  );
}

function ModelsPanel() {
  const titleId = useId();
  const views = useRoleViews();
  const go = useNav((state) => state.go);
  const status = useProviders((state) => state.status);
  const calibrations = useProviders((state) => state.calibrations);
  return (
    <Panel
      title="Models"
      titleId={titleId}
      right={
        <button
          type="button"
          className="link text-small"
          onClick={() => {
            go('settings');
          }}
        >
          Providers
        </button>
      }
    >
      {views.map((view) => {
        const entry =
          view.profile === undefined || view.model === undefined
            ? undefined
            : calibrations[calibrationKey(view.profile.id, view.model)];
        const speed = entry?.status === 'ready' ? entry.value?.tokensPerSec : undefined;
        return <ModelRow key={view.role} view={view} speed={speed} />;
      })}
      {status === 'error' ? (
        <p className="px-5 py-3.5 text-small text-failed">
          Provider settings are unavailable. Quick runs deterministic checks only.
        </p>
      ) : views.every((view) => view.model === undefined) ? (
        <p className="px-5 py-3.5 text-small text-text-3">
          Without a model, Quick crawls the app and runs smoke tests. Choose a Planner in Providers
          to add generated tests.
        </p>
      ) : null}
    </Panel>
  );
}

function ModelRow({ view, speed }: { view: RoleView; speed: number | undefined }) {
  const where =
    view.profile === undefined
      ? undefined
      : [
          view.profile.label,
          hostOf(view.profile.baseUrl),
          ...(speed === undefined ? [] : [tokensPerSecText(speed)]),
        ].join(' · ');
  return (
    <div
      className="border-b border-line px-5 py-3.5 last:border-b-0"
      data-testid={`models-${view.role}`}
    >
      <div className="flex items-center gap-3">
        <span className="text-text-2">{ROLE_INFO[view.role].label}</span>
        {view.locality === undefined ? null : <LocalityBadge locality={view.locality} />}
      </div>
      {view.model === undefined ? (
        <p className="mt-1.5 flex items-center gap-2 text-text-3">
          <ConnectionDot tone="idle" />
          No model
        </p>
      ) : (
        <>
          <p className="mt-1.5 flex items-center gap-2">
            <ConnectionDot tone={view.status.tone} />
            <span className="truncate font-mono text-[13px] text-text">{view.model}</span>
            {view.status.tone === 'passed' ? null : (
              <span className={`shrink-0 text-small ${TONE_TEXT[view.status.tone]}`}>
                {view.status.word}
              </span>
            )}
          </p>
          {where === undefined ? null : (
            <p className="mt-0.5 truncate pl-4 text-small text-text-3">{where}</p>
          )}
        </>
      )}
    </div>
  );
}

/** The mode header note: when the estimates were calibrated, with a way to refresh them. */
function CalibrationNote() {
  const go = useNav((state) => state.go);
  const planner = useProviders((state) => state.roles.planner);
  const calibration = useProviders(plannerCalibration);
  const busy = useProviders((state) =>
    planner === null
      ? false
      : state.calibrations[calibrationKey(planner.profileId, planner.model)]?.status === 'loading',
  );
  const recalibrate = useProviders((state) => state.recalibrate);
  const now = useNow(false);
  if (planner === null) {
    return (
      <span className="text-small text-text-3">
        No Planner model: Quick runs deterministic checks only ·{' '}
        <button
          type="button"
          className="link"
          onClick={() => {
            go('settings');
          }}
        >
          Choose a model
        </button>
      </span>
    );
  }
  return (
    <span className="text-small text-text-3" aria-live="polite">
      {busy
        ? 'Calibrating on this machine…'
        : calibration === undefined
          ? 'Not calibrated on this machine yet'
          : `Estimates calibrated on this machine ${relativeDay(calibration.measuredAt, now)}`}{' '}
      <button
        type="button"
        className="link ml-1.5"
        disabled={busy}
        data-testid="dashboard-recalibrate"
        onClick={() => {
          void recalibrate(planner.profileId, planner.model);
        }}
      >
        {calibration === undefined ? 'Calibrate' : 'Recalibrate'}
      </button>
    </span>
  );
}

function RecentProjects({
  projects,
  onSelect,
}: {
  projects: readonly RecentProject[];
  onSelect: (path: string) => void;
}) {
  const titleId = useId();
  const now = useNow(false);
  return (
    <Panel title="Recent projects" titleId={titleId}>
      {projects.length === 0 ? (
        <p className="px-5 py-4 text-small text-text-3">Folders you run appear here.</p>
      ) : (
        <ul>
          {projects.map((project) => {
            const score = project.lastRun?.score ?? null;
            const band = scoreBand(score);
            return (
              <li key={project.path} className="border-b border-line last:border-b-0">
                <button
                  type="button"
                  className="row-action flex w-full items-center gap-3 px-5 py-3 text-left last:rounded-b-panel"
                  onClick={() => {
                    onSelect(project.path);
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate font-medium text-text">{project.name}</span>
                      {project.trusted === false ? (
                        <span className="flex shrink-0 items-center gap-1 rounded-chip bg-warn/14 px-1.5 py-px text-small text-warn">
                          <ShieldIcon className="size-3" />
                          Not trusted
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-mono text-text-3">
                      {project.path}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    {project.lastRun === undefined ? (
                      <>
                        <span className="block text-text-3">no runs</span>
                        <span className="block text-small text-text-3">never run</span>
                      </>
                    ) : (
                      <>
                        <span className="flex items-center justify-end gap-1.5">
                          <span
                            aria-hidden
                            className={`size-1.5 rounded-full ${BAND_FILL[band]}`}
                          />
                          <span className="font-semibold text-text tabular-nums">
                            {score === null ? 'n/a' : String(Math.round(score * 100))}
                          </span>
                        </span>
                        <span className="block text-small text-text-3">
                          {relativeDay(project.lastRun.at, now)}
                        </span>
                      </>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function AttachPanel({
  inputRef,
  disabled,
  value,
  onChange,
  onAttach,
}: {
  inputRef: RefObject<HTMLInputElement>;
  disabled: boolean;
  value: string;
  onChange: (value: string) => void;
  onAttach: (url: string) => Promise<void>;
}) {
  const titleId = useId();
  const helpId = useId();
  const hostId = useId();
  const [problem, setProblem] = useState<string | null>(null);
  const host = attachHostLine(value);
  const HostIcon =
    host.kind === 'loopback' ? CheckIcon : host.kind === 'other' ? SlashCircleIcon : DashIcon;
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const checked = checkAttachUrl(value);
    if (!checked.ok) {
      setProblem(checked.reason);
      return;
    }
    setProblem(null);
    setBusy(true);
    try {
      await onAttach(checked.url);
    } catch (failure) {
      setProblem(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby={titleId}
      className="rounded-panel border border-line bg-bg-1 px-5 pt-4 pb-5"
    >
      <h2 id={titleId} className="flex items-center gap-2 text-[14px] leading-5 font-semibold">
        <LinkIcon className="size-4 text-text-2" />
        Attach to a running app
      </h2>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          ref={inputRef}
          type="text"
          inputMode="url"
          spellCheck={false}
          autoComplete="off"
          aria-label="App URL"
          aria-describedby={`${hostId} ${helpId}`}
          aria-invalid={problem === null ? undefined : true}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setProblem(null);
          }}
          className="field min-w-0 flex-1"
        />
        <Button type="submit" variant="secondary" busy={busy} disabled={disabled}>
          Attach
        </Button>
      </form>
      <p
        id={hostId}
        className="mt-2.5 flex items-center gap-1.5 text-small text-text-2"
        data-testid="attach-host-line"
        data-kind={host.kind}
      >
        <HostIcon aria-hidden className="size-3.5 shrink-0" strokeWidth={2.2} />
        {host.text}
      </p>
      <p
        id={helpId}
        className={`mt-3 text-small ${problem === null ? 'text-text-3' : 'text-failed'}`}
        role={problem === null ? undefined : 'alert'}
      >
        {problem ??
          'Any stack. Verdict runs nothing from the project. Loopback URLs only, unless allowed in Settings.'}
      </p>
    </section>
  );
}
