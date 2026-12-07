import { useId, useRef, useState } from 'react';
import type { AuditPrompt } from '../engine/audit-store';
import type { AuditStatus } from '../engine/audit-types';
import { Presence } from '../motion/Presence';
import { auditCommand } from '../ui/security';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { ChevronIcon, ClockIcon, LockIcon, PackageIcon, ShieldIcon, WarningIcon } from './icons';

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Packages shown by "Preview list". */
const PREVIEW_COUNT = 8;

/** Which dialog to show: a first ask, or the registry changed since consent was given. */
export function auditVariant(status: AuditStatus | null): 'ask' | 'changed' {
  return status?.consent != null &&
    !status.consented &&
    status.registry !== null &&
    status.consent.registryOrigin !== status.registry.origin
    ? 'changed'
    : 'ask';
}

function hostOf(origin: string): string {
  return URL.canParse(origin) ? new URL(origin).host : origin;
}

/** `pnpm default · no .npmrc override`, or where the registry came from. */
export function registrySourceText(status: AuditStatus): string {
  const pm = status.packageManager ?? 'npm';
  switch (status.registry?.source) {
    case 'env':
      return 'from npm_config_registry';
    case 'project_npmrc':
      return 'from .npmrc';
    case 'project_yarnrc':
      return 'from .yarnrc';
    case 'user_npmrc':
      return 'from your user .npmrc';
    case 'default':
    case undefined:
      return `${pm} default · no .npmrc override`;
  }
}

/** Why the audit cannot be allowed for this folder at all; null when it can. */
export function auditBlockedReason(status: AuditStatus): string | null {
  if (!status.trusted) {
    return 'This folder is not a trusted workspace. The audit runs a command in the project folder, so it needs trust first.';
  }
  if (!status.supported) {
    return status.lockfile === null
      ? 'The project has no lockfile. Install dependencies once so pnpm-lock.yaml, package-lock.json or yarn.lock exists.'
      : 'Yarn Berry and bun have no audit Verdict can run. npm, pnpm and Yarn classic are supported.';
  }
  if (status.registry === null) {
    return `Verdict could not resolve the registry${status.unresolvedReason === null ? '' : `: ${status.unresolvedReason}`}. Nothing is sent until it can.`;
  }
  return null;
}

function Payload({ status }: { status: AuditStatus }) {
  const [preview, setPreview] = useState(false);
  const listId = useId();
  const pm = status.packageManager ?? 'npm';
  const lockfile = status.lockfile ?? 'the lockfile';
  const sample = status.packageSample ?? [];
  const count = status.packageCount;
  return (
    <section className="mt-5 rounded-card bg-bg-2 px-4 pt-3.5 pb-4">
      <h3 className="text-[13px] leading-5 font-semibold text-text">
        What {pm} sends on each audit
      </h3>
      <div className="mt-2.5 space-y-2 text-[14px] leading-[22px] text-text">
        <div className="flex items-start gap-2.5">
          <ChevronIcon aria-hidden className="mt-1 size-3.5 shrink-0 text-text-3" />
          <p className="min-w-0 flex-1">
            Names and versions of the{' '}
            {count === undefined ? '' : `${count.toLocaleString('en-US')} `}packages in{' '}
            <code className="font-mono text-[13px] whitespace-nowrap">{lockfile}</code>
          </p>
          {sample.length === 0 ? null : (
            <button
              type="button"
              className="btn btn-ghost btn-sm -my-1 shrink-0"
              aria-expanded={preview}
              aria-controls={listId}
              onClick={() => {
                setPreview((value) => !value);
              }}
              data-testid="audit-preview-toggle"
            >
              {preview ? 'Hide list' : 'Preview list'}
            </button>
          )}
        </div>
        <Presence show={preview && sample.length > 0} className="ml-6">
          <div id={listId} className="rounded-chip border border-line bg-bg-0 px-3 py-2.5">
            <ul className="grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono text-[12px] leading-[18px] text-text-2">
              {sample.slice(0, PREVIEW_COUNT).map((entry) => (
                <li key={entry} className="truncate">
                  {entry}
                </li>
              ))}
            </ul>
            {count === undefined || count <= PREVIEW_COUNT ? null : (
              <p className="mt-2 text-small text-text-3">
                and {(count - Math.min(PREVIEW_COUNT, sample.length)).toLocaleString('en-US')} more,
                with dev and production dependencies alike
              </p>
            )}
          </div>
        </Presence>
        <div className="flex items-start gap-2.5">
          <ChevronIcon aria-hidden className="mt-1 size-3.5 shrink-0 text-text-3" />
          <p>
            The registry credentials configured in{' '}
            <code className="font-mono text-[13px]">.npmrc</code>, if any. The package manager sends
            them with the request.
          </p>
        </div>
      </div>
    </section>
  );
}

/**
 * Consent to send a project's dependency list to its package registry (DESIGN.md "Dependency
 * audit consent dialog"). First ask names the registry and how it was resolved; the changed
 * variant compares the allowed origin with the one resolved now. Allowing records consent for
 * that exact origin; nothing is sent from the dialog itself.
 */
export function AuditConsentDialog({
  open,
  prompt,
  onAllow,
  onDecline,
}: {
  open: boolean;
  prompt: AuditPrompt | null;
  /** Allows the question with this request id (the one the dialog rendered). */
  onAllow: (requestId: number) => void;
  onDecline: () => void;
}) {
  const declineRef = useRef<HTMLButtonElement>(null);
  const status = prompt?.status ?? null;
  const variant = auditVariant(status);
  const changed = variant === 'changed';
  const name = prompt?.projectName ?? 'this project';
  const pm = status?.packageManager ?? 'pnpm';
  const blocked =
    status === null
      ? null
      : (auditBlockedReason(status) ??
        (status.consentText.trim() === ''
          ? 'Verdict did not describe what the audit would send, so it cannot be allowed.'
          : null));
  const origin = status?.registry?.origin;
  const host = origin === undefined ? 'the registry' : hostOf(origin);

  return (
    <Dialog
      open={open}
      onClose={onDecline}
      initialFocus={declineRef}
      width={600}
      testId="audit-consent"
      icon={changed ? <WarningIcon className="size-5" /> : <PackageIcon className="size-5" />}
      title={changed ? 'The package registry changed' : `Allow dependency audit for ${name}?`}
      description={
        changed
          ? 'Your consent covers one registry origin. Before this run’s audit Verdict resolved a different one, so it skipped the audit and is asking again. The rest of the run carries on.'
          : `Standard and Deep runs can check your dependencies for known advisories. ${pm} asks the package registry, so your dependency list leaves this machine.`
      }
      footer={
        <div className="ml-auto flex gap-2">
          <Button
            ref={declineRef}
            variant="secondary"
            onClick={onDecline}
            data-testid="audit-decline"
          >
            {changed ? 'Keep audit off' : 'Not now'}
          </Button>
          <Button
            variant="primary"
            busy={prompt?.busy === true}
            disabled={!open || prompt === null || status === null || blocked !== null}
            onClick={() => {
              if (prompt !== null) {
                onAllow(prompt.requestId);
              }
            }}
            data-testid="audit-allow"
          >
            Allow audit via {host}
          </Button>
        </div>
      }
    >
      {status === null ? (
        <p className="mt-6 text-text-2" role={prompt?.error === null ? 'status' : 'alert'}>
          {prompt?.error ?? 'Reading the project’s package manager and registry…'}
        </p>
      ) : (
        <>
          {changed && status.consent !== null ? (
            <div className="mt-6 overflow-hidden rounded-card border border-line-2 bg-bg-0">
              <div className="flex items-baseline justify-between gap-4 border-b border-line px-4 py-3">
                <div className="min-w-0">
                  <p className="text-small text-text-3">You allowed</p>
                  <p className="mt-0.5 truncate font-mono text-[13px] text-text-2">
                    {status.consent.registryOrigin}
                  </p>
                </div>
                <p className="shrink-0 text-small text-text-3">
                  {DAY.format(status.consent.grantedAt)}
                </p>
              </div>
              <div className="px-4 py-3">
                <p className="text-small text-text-3">Now resolved</p>
                <p className="mt-0.5 truncate font-mono text-[14px] text-text">{origin}</p>
                <p className="mt-0.5 truncate text-small text-text-3">
                  {status.registryDetail === undefined
                    ? registrySourceText(status)
                    : `from ${status.registryDetail}`}
                </p>
              </div>
            </div>
          ) : (
            <div className="mt-6">
              <p className="text-small text-text-3">Registry that receives the request</p>
              <p className="mt-1.5 flex items-baseline justify-between gap-4 rounded-card border border-line-2 bg-bg-0 px-4 py-3">
                <span className="truncate font-mono text-[14px] text-text">
                  {origin ?? 'not resolved'}
                </span>
                {origin === undefined ? null : (
                  <span className="shrink-0 text-small text-text-3">
                    {registrySourceText(status)}
                  </span>
                )}
              </p>
            </div>
          )}
          {blocked === null ? null : (
            <p className="mt-4 flex items-start gap-2 text-small text-warn" role="alert">
              <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0" />
              {blocked}
            </p>
          )}
          <Payload key={prompt?.requestId} status={status} />
          {status.consentText.trim() === '' ? null : (
            <section className="mt-4" data-testid="audit-consent-text">
              <h3 className="text-[13px] leading-5 font-semibold text-text">What you allow</h3>
              <p className="mt-1.5 rounded-card border border-line-2 bg-bg-0 px-4 py-3 text-[13px] leading-5 text-text-2">
                {status.consentText}
              </p>
            </section>
          )}
          <ul className="mt-5 space-y-3 text-[13px] leading-5 text-text-3">
            <li className="flex gap-2.5">
              <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                Source code, environment variables, test results and findings stay on this machine.
              </span>
            </li>
            <li className="flex gap-2.5">
              <LockIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                Stored for <span className="font-semibold text-text">{name}</span> (
                <code className="font-mono break-all text-text-2" data-testid="audit-folder">
                  {status.canonicalPath}
                </code>
                ) and this exact registry origin. Verdict resolves the registry before every audit;
                if it changes, the audit is skipped and you are asked again. Turn it off any time in
                Settings › Projects.
              </span>
            </li>
            <li className="flex gap-2.5">
              <ClockIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                Runs only in Standard and Deep runs of a trusted workspace, as the fixed command{' '}
                <code className="font-mono text-text-2">{auditCommand(status.packageManager)}</code>
                . Without consent the audit is reported as not run and never lowers the score.
              </span>
            </li>
          </ul>
          {prompt?.error === null || prompt?.error === undefined ? null : (
            <p role="alert" className="mt-4 text-small text-failed">
              {prompt.error}
            </p>
          )}
        </>
      )}
    </Dialog>
  );
}
