import type { ReactNode, RefObject } from 'react';
import type { ProvisioningStatus } from '../engine/system-backend';
import { NODE_DOWNLOAD_URL } from '../ui/provisioning';
import { Button } from './Button';
import { CopyButton } from './CopyButton';
import { CheckIcon, CrossIcon, DashIcon, LinkIcon, RefreshIcon, WarningIcon } from './icons';

/** One mono line of the refusal box: what was looked for and what was found. */
export function toolLines(
  status: ProvisioningStatus | null,
  checking: boolean,
): { node: string; pm: string } {
  if (checking) {
    return { node: 'checking…', pm: 'checking…' };
  }
  const node = status?.tools.find((tool) => tool.name === 'node');
  const managers = (status?.tools ?? []).filter((tool) => tool.name !== 'node' && tool.found);
  return {
    node:
      node?.found === true
        ? `${node.path}${node.version === null ? '' : ` · ${node.version}`}`
        : 'not found on PATH outside a project folder',
    pm:
      managers.length > 0
        ? `${managers.map((tool) => tool.name).join(', ')} found`
        : 'not found · installed with Node.js or Corepack',
  };
}

/**
 * Managed launch is not possible: Node.js is missing on this computer (SPEC §1.2). `refused`:
 * the engine refused a start just now (nothing was started); otherwise the last check found no
 * Node.js and the Run button waits for attach mode (DESIGN.md "Managed launch refused").
 */
export function NodeMissingAlert({
  refused,
  projectName,
  status,
  checking,
  onUseAttach,
  onCheck,
}: {
  refused: boolean;
  projectName: string;
  status: ProvisioningStatus | null;
  checking: boolean;
  onUseAttach: () => void;
  onCheck: () => void;
}) {
  const lines = toolLines(status, checking);
  return (
    <div
      role="alert"
      className="flex items-start gap-3.5 rounded-panel border border-failed/40 bg-failed/7 px-[18px] py-4"
      data-testid="node-missing-alert"
      data-refused={refused}
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-card bg-failed/14 text-failed">
        <CrossIcon className="size-4" strokeWidth={2.2} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-[14px] leading-5 font-semibold">
            {refused
              ? 'Managed launch refused: Node.js is not installed'
              : 'Managed launch needs Node.js'}
          </span>
          <span className="max-w-[70ch] text-text-2">
            Verdict found no Node.js on PATH outside a project folder, so it cannot run{' '}
            {projectName}’s scripts.{refused ? ' Nothing was started.' : ''}
          </span>
        </div>
        <div className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-card border border-line bg-bg-0 px-3 py-2.5 font-mono text-mono">
          <span className="text-text">node</span>
          <span className="break-words text-warn" data-testid="node-line">
            {lines.node}
          </span>
          <span className="text-text">package manager</span>
          <span className="break-words text-warn">{lines.pm}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            icon={<LinkIcon />}
            onClick={onUseAttach}
            data-testid="use-attach-mode"
          >
            Use attach mode
          </Button>
          <Button
            variant="secondary"
            icon={<RefreshIcon />}
            busy={checking}
            onClick={onCheck}
            data-testid="node-check-again"
          >
            Check again
          </Button>
          <CopyButton text={NODE_DOWNLOAD_URL} label="Copy Node.js download link" />
        </div>
        <span className="text-small text-text-3">
          Attach mode tests an app you start yourself. It needs no Node.js on this computer.
        </span>
      </div>
    </div>
  );
}

/**
 * Managed / Attach inside the project card while Node.js is missing, with the attach URL field
 * under it when Attach is chosen.
 */
/** Arrow keys in the two-option radio group: the index to select (0 Managed, 1 Attach), or null. */
export function radioKeyTarget(key: string, attach: boolean): 0 | 1 | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
    case 'ArrowLeft':
    case 'ArrowUp':
      return attach ? 0 : 1;
    default:
      return null;
  }
}

export function LaunchSwitch({
  attach,
  url,
  onManaged,
  onAttach,
  onUrl,
  inputRef,
}: {
  attach: boolean;
  url: string;
  onManaged: () => void;
  onAttach: () => void;
  onUrl: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement>;
}) {
  const segment = (on: boolean) =>
    `filter-chip inline-flex h-7 items-center gap-1.5 rounded-control px-3 text-small font-semibold ${
      on ? 'bg-bg-3 text-text' : 'text-text-2'
    }`;
  return (
    <div
      className="flex flex-col gap-3 border-t border-line px-5 pt-3.5 pb-4"
      data-testid="launch-switch"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-[52px] text-small text-text-3" id="launch-label">
          Launch
        </span>
        <div
          role="radiogroup"
          aria-labelledby="launch-label"
          className="inline-flex gap-0.5 rounded-card border border-line bg-bg-0 p-[3px]"
          onKeyDown={(event) => {
            const next = radioKeyTarget(event.key, attach);
            if (next === null) {
              return;
            }
            event.preventDefault();
            const radios =
              event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
            radios[next]?.focus();
            (next === 0 ? onManaged : onAttach)();
          }}
        >
          <button
            type="button"
            role="radio"
            aria-checked={!attach}
            tabIndex={attach ? -1 : 0}
            className={segment(!attach)}
            onClick={onManaged}
          >
            Managed
            <span className="inline-flex items-center gap-1 font-medium text-warn">
              <WarningIcon className="size-3" strokeWidth={2.4} />
              needs Node.js
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={attach}
            tabIndex={attach ? 0 : -1}
            className={segment(attach)}
            onClick={onAttach}
            data-testid="launch-attach"
          >
            <LinkIcon className="size-3.5" />
            Attach
          </button>
        </div>
        <span className="text-small text-text-3">
          {attach
            ? 'Verdict tests the app at a URL you give it'
            : 'Runs the project’s scripts with its package manager'}
        </span>
      </div>
      {attach ? (
        <div className="flex flex-col gap-1.5 pl-16">
          <label htmlFor="launch-url" className="text-small font-medium text-text-2">
            URL of the running app
          </label>
          <input
            id="launch-url"
            ref={inputRef}
            type="url"
            className="field max-w-[360px]"
            value={url}
            spellCheck={false}
            onChange={(event) => {
              onUrl(event.target.value);
            }}
          />
          <span className="text-small text-text-3">
            Start it yourself first, for example{' '}
            <span className="font-mono text-text-2">pnpm dev</span> in a terminal. Verdict runs
            nothing from the project.
          </span>
        </div>
      ) : null}
    </div>
  );
}

function ToolRow({
  name,
  state,
  value,
  note,
  action,
}: {
  name: string;
  state: 'ok' | 'missing' | 'neutral';
  value: string;
  note: string;
  action?: ReactNode;
}) {
  const Glyph = state === 'ok' ? CheckIcon : state === 'missing' ? WarningIcon : DashIcon;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 border-t border-line px-4 py-2.5">
      <span className="font-medium">{name}</span>
      <span
        className={`inline-flex items-center gap-1.5 text-small ${state === 'missing' ? 'text-warn' : 'text-text-2'}`}
      >
        <Glyph className="size-3.5" strokeWidth={2.2} />
        {value}
      </span>
      <span className="col-span-full text-small text-text-3">{note}</span>
      {action === undefined ? null : <span className="col-span-full pt-1.5">{action}</span>}
    </div>
  );
}

/** "This computer": what managed launch and tests need, from the last check. */
export function HostToolsPanel({
  status,
  onSetUp,
}: {
  status: ProvisioningStatus;
  onSetUp: () => void;
}) {
  const node = status.tools.find((tool) => tool.name === 'node');
  const managers = status.tools.filter((tool) => tool.name !== 'node' && tool.found);
  const browserReady = status.browser.state === 'installed';
  const checked = new Date(status.checkedAt).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return (
    <section
      aria-labelledby="host-tools-title"
      className="rounded-panel border border-line bg-bg-1"
      data-testid="host-tools-panel"
    >
      <div className="flex items-center px-4 py-3">
        <h2 id="host-tools-title" className="font-semibold">
          This computer
        </h2>
        <span className="ml-auto text-small text-text-3 tabular-nums">checked {checked}</span>
      </div>
      <ToolRow
        name="Node.js"
        state={node?.found === true ? 'ok' : 'missing'}
        value={node?.found === true ? (node.version ?? 'Found') : 'Not found'}
        note="Needed for managed launch"
      />
      <ToolRow
        name="Package manager"
        state={managers.length > 0 ? 'ok' : 'missing'}
        value={managers.length > 0 ? managers.map((tool) => tool.name).join(', ') : 'Not found'}
        note="npm comes with Node.js"
      />
      <ToolRow name="Engine runtime" state="ok" value="Bundled" note="Attach mode works" />
      <ToolRow
        name="Test browser"
        state={browserReady ? 'ok' : 'missing'}
        value={
          browserReady
            ? 'Ready'
            : status.browser.state === 'downloading'
              ? 'Downloading'
              : 'Not downloaded'
        }
        note={`Chromium ${status.browser.expectedVersion} for Playwright`}
        action={
          browserReady ? undefined : (
            <Button variant="secondary" size="sm" onClick={onSetUp} data-testid="open-setup">
              Set up the browser…
            </Button>
          )
        }
      />
      <div className="h-1" />
    </section>
  );
}
