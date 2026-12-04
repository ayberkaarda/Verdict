import { type RefObject, useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorMessage, startRun, useBackend } from '../app/backend';
import { useNav } from '../app/nav';
import { Button } from '../components/Button';
import { FolderIcon, LinkIcon, PlayIcon, ShieldIcon } from '../components/icons';
import { Panel, SectionLabel, StatusChip } from '../components/primitives';
import { ScoreRing } from '../components/ScoreRing';
import { WorkspaceTrustDialog } from '../components/WorkspaceTrustDialog';
import type { RunMode, RunTarget, WorkspaceTrustStatus } from '../engine/run-events';
import { countTests, elapsedMs, folderName } from '../engine/run-state';
import { type RecentProject, runStore, useRunStore } from '../engine/run-store';
import { checkAttachUrl } from '../ui/attach-url';
import { clock, relativeDay, runDuration, runLabel, startedLabel } from '../ui/format';
import { MODES, type ModeInfo } from '../ui/modes';
import { BAND_FILL, scoreBand } from '../ui/status-style';
import { useNow } from '../ui/use-now';

interface TrustPrompt {
  status: WorkspaceTrustStatus;
  open: boolean;
  busy: boolean;
  error: string | null;
}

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

  const [mode, setMode] = useState<RunMode>('quick');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trust, setTrust] = useState<TrustPrompt | null>(null);
  const attachInput = useRef<HTMLInputElement>(null);

  // Ask the engine for the trust state of the chosen folder, so the card shows it before a run.
  const projectPath = project?.path;
  useEffect(() => {
    if (projectPath === undefined) {
      return undefined;
    }
    let live = true;
    backend.trustStatus(projectPath).then(
      (status) => {
        if (live) {
          runStore()
            .getState()
            .setProjectTrust(projectPath, status.state === 'trusted');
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

  const launch = useCallback(
    async (target: RunTarget) => {
      setError(null);
      await startRun(backend, { target, mode: 'quick' });
      go('run');
    },
    [backend, go],
  );

  const runManaged = useCallback(async () => {
    if (projectPath === undefined || starting) {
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
      setError(errorMessage(failure));
    } finally {
      setStarting(false);
    }
  }, [backend, launch, projectPath, starting]);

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
      setTrust((prev) =>
        prev === null ? null : { ...prev, busy: false, error: errorMessage(failure) },
      );
    }
  };

  // Ctrl+Enter runs Verdict from anywhere on the Dashboard.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && trust?.open !== true) {
        event.preventDefault();
        void runManaged();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [runManaged, trust?.open]);

  const pickFolder = async () => {
    setError(null);
    try {
      const path = await backend.pickFolder();
      if (path !== null) {
        runStore().getState().rememberProject(path);
        selectProject(path);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const others = projects.filter((entry) => entry.path !== project?.path);
  const canRun = project !== undefined && !runLive;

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
                <ProjectCard project={project} />
              )}
            </div>
          </section>

          <section aria-labelledby="mode-label" className="mt-10">
            <div className="flex items-center justify-between gap-4">
              <SectionLabel id="mode-label">Mode</SectionLabel>
              <span className="text-small text-text-3">Phase 1 runs Quick without a model</span>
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
                  selected={mode === info.mode}
                  onSelect={() => {
                    setMode(info.mode);
                  }}
                />
              ))}
            </div>
          </section>

          <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-3">
            <Button
              variant="primary"
              size="lg"
              icon={<PlayIcon />}
              busy={starting}
              disabled={!canRun}
              onClick={() => {
                void runManaged();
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
              ) : project === undefined ? (
                <p className="text-text-2">Choose a folder or attach to a running app.</p>
              ) : (
                <>
                  <p className="font-semibold text-text">
                    Quick · managed launch of {project.name}
                  </p>
                  <p className="text-text-2">
                    First results in about 30 s ·{' '}
                    <kbd className="font-mono text-mono text-text-2">Ctrl+Enter</kbd>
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
        </div>

        <aside className="flex min-w-0 flex-[0_1_320px] flex-col gap-5" aria-label="Side panel">
          <ModelsPanel />
          <RecentProjects
            projects={others}
            onSelect={(path) => {
              selectProject(path);
            }}
          />
          <AttachPanel
            inputRef={attachInput}
            disabled={runLive}
            onAttach={async (url) => {
              await launch(
                projectPath === undefined
                  ? { kind: 'attach', url }
                  : { kind: 'attach', url, projectPath },
              );
            }}
          />
        </aside>
      </div>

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

function ProjectCard({ project }: { project: RecentProject }) {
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
    </div>
  );
}

function ModeCard({
  info,
  selected,
  onSelect,
}: {
  info: ModeInfo;
  selected: boolean;
  onSelect: () => void;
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
      <ul className={`mt-3 space-y-1 ${disabled ? 'text-text-3' : 'text-text-2'}`}>
        <li>up to {String(info.maxTests)} tests</li>
        <li>{info.available ? 'no model calls in Phase 1' : info.extras}</li>
        {info.available ? <li>{info.extras}</li> : <li>Comes with a later phase</li>}
      </ul>
    </div>
  );
}

function ModelsPanel() {
  const titleId = useId();
  return (
    <Panel title="Models" titleId={titleId}>
      {(['Planner', 'Analyzer'] as const).map((role) => (
        <div key={role} className="border-b border-line px-5 py-3.5">
          <div className="flex items-center gap-3">
            <span className="text-text-2">{role}</span>
            <span className="rounded-chip border border-line-2 px-1.5 py-px text-small text-text-2">
              No model (Phase 1)
            </span>
          </div>
        </div>
      ))}
      <p className="px-5 py-3.5 text-small text-text-3">
        Quick runs crawl the app and run smoke tests without a model. Planning, generated tests and
        failure analysis come with Phase 2.
      </p>
    </Panel>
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
  onAttach,
}: {
  inputRef: RefObject<HTMLInputElement>;
  disabled: boolean;
  onAttach: (url: string) => Promise<void>;
}) {
  const titleId = useId();
  const helpId = useId();
  const [value, setValue] = useState('http://localhost:5173');
  const [problem, setProblem] = useState<string | null>(null);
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
          aria-describedby={helpId}
          aria-invalid={problem === null ? undefined : true}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setProblem(null);
          }}
          className="field min-w-0 flex-1"
        />
        <Button type="submit" variant="secondary" busy={busy} disabled={disabled}>
          Attach
        </Button>
      </form>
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
