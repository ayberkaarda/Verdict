import { useRef } from 'react';
import type { WorkspaceScript, WorkspaceTrustStatus } from '../engine/run-events';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { LinkIcon, PlayIcon, ShieldIcon, WarningIcon } from './icons';
import { SectionLabel } from './primitives';

/** Scripts a package manager runs on install by itself. */
const LIFECYCLE = new Set(['preinstall', 'install', 'postinstall', 'prepare']);

function where(script: WorkspaceScript): string {
  return script.package === '' ? 'the root package' : script.package;
}

/**
 * The workspace trust prompt (SPEC §4.8): canonical path, the "does not sandbox" statement,
 * the launch plan with resolved commands, lifecycle scripts, what changed since the last grant,
 * and the three ways out.
 */
export function WorkspaceTrustDialog({
  status,
  open,
  busy,
  error,
  onTrust,
  onCancel,
  onAttachInstead,
}: {
  status: WorkspaceTrustStatus | null;
  open: boolean;
  busy: boolean;
  error: string | null;
  onTrust: () => void;
  onCancel: () => void;
  onAttachInstead: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const changed = status?.state === 'changed';
  const services = status?.launchPlan?.services ?? [];
  const scripts = status?.scripts ?? [];
  const lifecycle = scripts.filter((script) => LIFECYCLE.has(script.name));
  const flagged = scripts.filter((script) => script.markers.length > 0);

  return (
    <Dialog
      open={open}
      onClose={onCancel}
      initialFocus={cancelRef}
      testId="trust-dialog"
      icon={<ShieldIcon className="size-5" />}
      title={changed ? 'Trust this folder again?' : 'Trust this folder?'}
      footer={
        <>
          <Button variant="ghost" icon={<LinkIcon />} onClick={onAttachInstead} className="-ml-3">
            Attach to URL instead
          </Button>
          <div className="ml-auto flex gap-2">
            <Button ref={cancelRef} variant="secondary" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<PlayIcon />}
              busy={busy}
              onClick={onTrust}
              data-testid="trust-and-launch"
            >
              Trust and launch
            </Button>
          </div>
        </>
      }
    >
      <div className="mt-3 pl-14">
        <code className="inline-block max-w-full truncate rounded-control border border-line bg-bg-2 px-3 py-1.5 font-mono text-[13px] leading-5 text-text">
          {status?.canonicalPath ?? ''}
        </code>
      </div>
      {changed ? (
        <p className="mt-4 flex items-center gap-2 text-small text-warn">
          <WarningIcon className="size-4 shrink-0" />
          {status.scriptsChanged && status.lockfileChanged
            ? 'Scripts and the lockfile changed since you trusted this folder.'
            : status.scriptsChanged
              ? 'Scripts changed since you trusted this folder.'
              : 'The lockfile changed since you trusted this folder.'}
        </p>
      ) : null}
      <p className="mt-5 text-[14px] leading-[22px] text-text">
        Install and launch run this project&apos;s code with your privileges.{' '}
        <strong className="font-semibold">Verdict does not sandbox it.</strong>
      </p>

      <div className="mt-6">
        <SectionLabel>Launch plan</SectionLabel>
      </div>
      {services.length === 0 ? (
        <p className="mt-3 rounded-card border border-line bg-bg-2 px-4 py-3 text-small text-text-2">
          No launch plan could be derived from this folder. A managed run stops before installing
          anything; attaching to a running app still works.
        </p>
      ) : (
        <div className="mt-3 overflow-hidden rounded-card border border-line">
          <table className="w-full border-collapse text-left">
            <thead className="bg-bg-2">
              <tr className="h-9 text-label font-semibold tracking-[0.04em] text-text-3 uppercase">
                <th scope="col" className="pl-4 font-semibold">
                  Service
                </th>
                <th scope="col" className="font-semibold">
                  Command
                </th>
                <th scope="col" className="pr-4 font-semibold">
                  Folder
                </th>
              </tr>
            </thead>
            <tbody>
              {services.map((service) => (
                <tr key={service.name} className="h-10 border-t border-line">
                  <th scope="row" className="pl-4 font-semibold text-text">
                    {service.name}
                  </th>
                  <td className="pr-4 font-mono text-mono text-text">{service.command}</td>
                  <td className="pr-4 font-mono text-mono text-text-2">{service.cwd}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {lifecycle.length === 0 ? null : (
        <p className="mt-3 flex gap-2 text-small text-text-2">
          <WarningIcon className="mt-px size-4 shrink-0 text-warn" />
          <span>
            Install runs lifecycle scripts, including{' '}
            {lifecycle.map((script, index) => (
              <span key={`${script.package}:${script.name}`}>
                {index > 0 ? ', ' : ''}
                <code className="font-mono text-mono text-text">{script.name}</code> in{' '}
                {where(script)} (
                <code className="font-mono text-mono text-text">{script.body}</code>)
              </span>
            ))}
            .
          </span>
        </p>
      )}
      {flagged.length === 0 ? null : (
        <ul className="mt-3 space-y-1 rounded-card border border-line bg-bg-0 px-4 py-3">
          {flagged.map((script) => (
            <li key={`${script.package}:${script.name}`} className="flex gap-3 font-mono text-mono">
              <span className="shrink-0 text-text-2">{script.name}</span>
              <span className="min-w-0 truncate text-text" title={script.body}>
                {script.body}
              </span>
              <span className="ml-auto shrink-0 text-warn">{script.markers.join(' ')}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-4 text-small text-text-3">
        Trust is stored for this exact path. If scripts or the lockfile change, Verdict shows the
        changes before the next launch.
      </p>
      {error === null ? null : (
        <p role="alert" className="mt-4 text-small text-failed">
          {error}
        </p>
      )}
    </Dialog>
  );
}
