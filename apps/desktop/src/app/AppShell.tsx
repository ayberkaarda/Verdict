import type { ComponentType, ReactNode, SVGProps } from 'react';
import { StatusPill } from '../components/StatusPill';
import { GridIcon, HistoryIcon, PlayCircleIcon, SlidersIcon } from '../components/icons';
import { Dot } from '../components/primitives';
import type { StatusView } from '../engine/types';
import { type ViewName, useNav } from './nav';

const NAV: { view: ViewName; label: string; Icon: ComponentType<SVGProps<SVGSVGElement>> }[] = [
  { view: 'dashboard', label: 'Dashboard', Icon: GridIcon },
  { view: 'run', label: 'Current run', Icon: PlayCircleIcon },
  { view: 'history', label: 'History', Icon: HistoryIcon },
  { view: 'settings', label: 'Settings', Icon: SlidersIcon },
];

function Logo() {
  return (
    <div className="grid size-9 place-items-center rounded-card border border-line-2 bg-bg-1">
      <svg width={18} height={18} viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="m6 8 6 9 6-9"
          className="stroke-accent"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

/** Icon rail: logo, then one item per screen (active = bg-3 with an accent icon). */
function Rail({ runLive }: { runLive: boolean }) {
  const view = useNav((state) => state.view);
  const go = useNav((state) => state.go);
  return (
    <nav
      aria-label="Main"
      className="flex w-15 shrink-0 flex-col items-center gap-2 border-r border-line bg-bg-0 py-3"
    >
      <div className="mb-3">
        <Logo />
        <span className="sr-only">Verdict</span>
      </div>
      {NAV.map(({ view: target, label, Icon }) => (
        <button
          key={target}
          type="button"
          className="nav-item relative"
          aria-label={label}
          title={label}
          aria-current={view === target ? 'page' : undefined}
          data-testid={`nav-${target}`}
          onClick={() => {
            go(target);
          }}
        >
          <Icon className="size-5" strokeWidth={1.9} />
          {target === 'run' && runLive ? (
            <span
              aria-hidden
              className="absolute top-2 right-2 size-1.5 animate-pulse-soft rounded-full bg-accent"
            />
          ) : null}
        </button>
      ))}
    </nav>
  );
}

/** Top bar: project name and path, model status per role, engine status. */
function TopBar({
  projectName,
  projectPath,
  engine,
}: {
  projectName: string | undefined;
  projectPath: string | undefined;
  engine: StatusView;
}) {
  return (
    <header className="flex min-h-13 shrink-0 items-center justify-between gap-6 border-b border-line px-6">
      <div className="flex min-w-0 items-baseline gap-2.5">
        {projectName === undefined ? (
          <span className="text-text-3">No project selected</span>
        ) : (
          <>
            <span className="truncate font-semibold text-text">{projectName}</span>
            {projectPath === undefined ? null : (
              <span className="truncate font-mono text-mono text-text-3">{projectPath}</span>
            )}
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-4 text-small">
        <div className="flex items-center gap-2" data-testid="model-status">
          <Dot className="bg-text-3" />
          <span className="text-text-3">Planner · Analyzer</span>
          <span className="text-text-2">No model (Phase 1)</span>
        </div>
        <span aria-hidden className="h-4 w-px bg-line-2" />
        <StatusPill view={engine} />
      </div>
    </header>
  );
}

export function AppShell({
  children,
  banner,
  projectName,
  projectPath,
  engine,
  runLive,
}: {
  children: ReactNode;
  banner?: ReactNode;
  projectName: string | undefined;
  projectPath: string | undefined;
  engine: StatusView;
  runLive: boolean;
}) {
  return (
    <div className="flex h-screen min-h-0 overflow-hidden">
      <Rail runLive={runLive} />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar projectName={projectName} projectPath={projectPath} engine={engine} />
        {banner}
        <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
      </div>
    </div>
  );
}
