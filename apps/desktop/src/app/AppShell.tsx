import type { ComponentType, ReactNode, SVGProps } from 'react';
import { StatusPill } from '../components/StatusPill';
import { GridIcon, HistoryIcon, PlayCircleIcon, SlidersIcon } from '../components/icons';
import { ConnectionDot, LocalityBadge, TONE_TEXT } from '../components/ProviderBadges';
import type { StatusView } from '../engine/types';
import { ROLE_INFO } from '../ui/providers';
import { type ViewName, railView, useNav } from './nav';
import { useRoleViews } from './provider-views';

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
  const view = useNav((state) => railView(state.view, state.test));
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

/**
 * Model status per role (dot + role + model, or a state word) and the persistent "Cloud model"
 * badge while any role uses a cloud provider (SPEC §4.8).
 */
function ModelStatus() {
  const views = useRoleViews();
  const cloud = views.filter((view) => view.locality === 'cloud' && view.profile !== undefined);
  const providers = [...new Set(cloud.map((view) => view.profile?.label ?? ''))];
  return (
    <div className="flex min-w-0 items-center gap-3" data-testid="model-status">
      {views.map((view, index) => (
        <div key={view.role} className="flex min-w-0 items-center gap-2">
          {index > 0 ? <span aria-hidden className="mr-1 h-4 w-px bg-line-2" /> : null}
          <ConnectionDot tone={view.status.tone} />
          <span className="text-text-3">{ROLE_INFO[view.role].label}</span>
          {view.status.tone === 'passed' ? (
            <span className="max-w-44 truncate font-mono text-mono text-text">{view.model}</span>
          ) : (
            <span
              className={`truncate ${view.status.tone === 'idle' ? 'text-text-2' : TONE_TEXT[view.status.tone]}`}
            >
              {view.status.word}
            </span>
          )}
        </div>
      ))}
      {cloud.length === 0 ? null : (
        <span
          title={`${providers.join(', ')} used by ${cloud.map((view) => ROLE_INFO[view.role].label).join(' and ')}`}
        >
          <LocalityBadge locality="cloud" detail={providers.join(', ')} testId="cloud-badge" />
        </span>
      )}
    </div>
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
        <ModelStatus />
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
