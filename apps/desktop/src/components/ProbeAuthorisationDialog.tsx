import { useRef } from 'react';
import type { ProbeAuthorisationRequest } from '../engine/run-events';
import { ViewTransition } from '../motion/ViewTransition';
import { PROBES, PROBE_REQUEST_CAP, countdownText, probeHost, probeInfo } from '../ui/probes';
import { Button } from './Button';
import { Dialog } from './Dialog';
import {
  CheckIcon,
  ClockIcon,
  CrosshairIcon,
  InfoIcon,
  ShieldIcon,
  TagIcon,
  UserIcon,
  WarningIcon,
} from './icons';
import { MethodTag } from './ProbeChips';

export type ProbeDialogVariant = 'pre_run' | 'in_run';

export interface ProbeAuthorisationDialogProps {
  open: boolean;
  variant: ProbeDialogVariant;
  /** The question: built by the Dashboard before a Deep attach run, or sent by the run. */
  request: ProbeAuthorisationRequest | null;
  /** `api · reused`: the service behind an in-run request. */
  serviceTag?: string | undefined;
  /** The question's identity (run and origin): focus returns to Decline when it changes. */
  identity?: string | undefined;
  /** `#45`: the run an in-run request belongs to. */
  runLabel?: string | undefined;
  /** In-run with an engine estimate: time left until the request is withdrawn. */
  countdown?: { remainingMs: number; totalMs: number } | null | undefined;
  /** In-run: PROBING started without an answer; the question is closed. */
  withdrawn?: boolean | undefined;
  /** In-run: the engine refused the answer because it no longer waits for it. */
  notPending?: boolean | undefined;
  busy?: 'authorise' | 'decline' | null | undefined;
  error?: string | null | undefined;
  /**
   * Escape and the scrim close the dialog. Off for an open in-run question (only the buttons
   * answer it); the pre-run question may be dismissed, which starts nothing.
   */
  dismissible?: boolean | undefined;
  onAuthorise: () => void;
  onDecline: () => void;
  /** Closes a withdrawn question, or dismisses a dismissible one. */
  onClose: () => void;
}

const FACTS = [
  {
    Icon: ClockIcon,
    title: 'This run only',
    body: 'Never stored. Every Deep run asks again.',
  },
  {
    Icon: ShieldIcon,
    title: 'Loopback only',
    body: 'Requests to any other host are refused.',
  },
] as const;

/** The probes the request names, in run order, with the fixed table's words and methods. */
function listedProbes(request: ProbeAuthorisationRequest) {
  const named = new Map(request.probes.map((probe) => [probe.id, probe]));
  return PROBES.filter((info) => named.has(info.id)).map((info) => ({
    info: probeInfo(info.id),
    cap: named.get(info.id)?.maxRequests ?? info.cap,
  }));
}

/**
 * Authorise security probes against an origin Verdict did not start (DESIGN.md "Probe
 * authorisation dialog"): before a Deep attach run, or during a run for a reused loopback service.
 * The answer covers this run and this origin only and is never stored. Only the buttons answer:
 * Escape and the scrim do nothing while the question is open. A withdrawn question loses its
 * answer buttons and can only be closed.
 */
export function ProbeAuthorisationDialog({
  open,
  variant,
  request,
  serviceTag,
  identity,
  runLabel,
  countdown,
  withdrawn: timedOut = false,
  notPending = false,
  busy = null,
  error = null,
  dismissible,
  onAuthorise,
  onDecline,
  onClose,
}: ProbeAuthorisationDialogProps) {
  const decline = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const preRun = variant === 'pre_run';
  const host = request === null ? null : probeHost(request.origin);
  const probes = request === null ? [] : listedProbes(request);
  const urgent = countdown !== null && countdown !== undefined && countdown.remainingMs <= 10_000;
  const service = serviceTag?.split(' · ')[0] ?? 'this service';
  // The disclosure follows the request's own kind: a reused service, or an origin the run did
  // not start for probing without a question (attached, or forwarding to another host).
  const reused = !preRun && request?.kind === 'reused';
  const withdrawn = timedOut || notPending;

  return (
    <Dialog
      open={open}
      dismissible={dismissible ?? withdrawn}
      onClose={onClose}
      width={680}
      testId="probe-authorisation"
      initialFocus={withdrawn ? closeRef : decline}
      focusKey={`${identity ?? request?.origin ?? ''}:${withdrawn ? 'ended' : 'open'}`}
      icon={<CrosshairIcon className="size-5" />}
      title={
        preRun
          ? 'Authorise security probes for this run?'
          : reused
            ? 'Probe a reused service as well?'
            : 'Probe this origin as well?'
      }
      description={
        preRun
          ? 'Deep mode sends requests that try to break your app’s security: malformed input, redirect and session tricks, and repeated logins. Verdict did not start this app, so it asks before probing it.'
          : reused
            ? `Verdict found ${service} already running on this address and reused it instead of starting it, so it did not launch that process. Tests keep running while you decide.`
            : 'The run asks before probing this origin: it was not started by this run for probing without a question (it was attached, or it forwards requests to another host). Tests keep running while you decide.'
      }
      footer={
        <ViewTransition viewKey={withdrawn ? 'withdrawn' : 'open'} className="w-full">
          <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-2">
            {notPending ? (
              <span className="flex items-center gap-1.5 text-small text-text-2">
                <InfoIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
                No longer pending · the summary records the outcome
              </span>
            ) : withdrawn ? (
              <span className="flex items-center gap-1.5 text-small text-text-2">
                <ClockIcon aria-hidden className="size-3.5 text-warn" strokeWidth={2.2} />
                Not answered · question withdrawn
              </span>
            ) : preRun ? (
              <span className="text-small text-text-3">
                Asked before this run starts · applies to this origin only
              </span>
            ) : countdown === null || countdown === undefined ? (
              <span className="text-small text-text-3">
                Asked until probing starts · applies to this origin only
              </span>
            ) : (
              <span
                role="timer"
                aria-live="off"
                aria-label={`Probing starts in about ${countdownText(countdown.remainingMs)}`}
                className="flex items-center gap-2 text-small text-text-2"
                data-testid="probe-countdown"
              >
                <ClockIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
                Probing starts in about
                <span className="font-mono text-text tabular-nums">
                  {countdownText(countdown.remainingMs)}
                </span>
                <span aria-hidden className="h-1 w-[88px] overflow-hidden rounded-full bg-bg-3">
                  <span
                    className={`countdown-bar block h-full rounded-full ${urgent ? 'bg-warn' : 'bg-accent'}`}
                    style={{
                      transform: `scaleX(${String(Math.max(0, Math.min(1, countdown.remainingMs / Math.max(1, countdown.totalMs))))})`,
                    }}
                  />
                </span>
              </span>
            )}
            <div className="ml-auto flex gap-2">
              {withdrawn ? (
                <Button
                  ref={closeRef}
                  variant="secondary"
                  onClick={onClose}
                  data-testid="probe-close"
                >
                  Close
                </Button>
              ) : (
                <>
                  <Button
                    ref={decline}
                    variant="secondary"
                    busy={busy === 'decline'}
                    disabled={busy === 'authorise'}
                    onClick={onDecline}
                    data-testid="probe-decline"
                  >
                    Not this run
                  </Button>
                  <Button
                    variant="primary"
                    busy={busy === 'authorise'}
                    disabled={busy === 'decline'}
                    onClick={onAuthorise}
                    data-testid="probe-authorise"
                  >
                    Authorise for this run
                  </Button>
                </>
              )}
            </div>
          </div>
        </ViewTransition>
      }
    >
      {request === null ? null : (
        <div
          className="mt-6"
          data-variant={notPending ? 'not_pending' : withdrawn ? 'withdrawn' : variant}
        >
          <ViewTransition viewKey={notPending ? 'not_pending' : withdrawn ? 'withdrawn' : 'open'}>
            {notPending ? (
              <div
                role="status"
                className="mb-4 flex gap-2.5 rounded-card border border-line-2 bg-bg-2 px-3.5 py-3"
                data-testid="probe-not-pending"
              >
                <InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-text-2" />
                <div className="text-small">
                  <p className="font-semibold text-text">No longer pending</p>
                  <p className="mt-0.5 text-text-2">
                    Run {runLabel ?? 'this run'} no longer waits for this answer: it was answered,
                    withdrawn when probing started, or the run ended. The probe summary records the
                    outcome.
                  </p>
                </div>
              </div>
            ) : withdrawn ? (
              <div
                role="status"
                className="mb-4 flex gap-2.5 rounded-card border border-warn/35 bg-warn/8 px-3.5 py-3"
                data-testid="probe-withdrawn"
              >
                <WarningIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
                <div className="text-small">
                  <p className="font-semibold text-text">
                    Withdrawn: probing started without an answer
                  </p>
                  <p className="mt-0.5 text-text-2">
                    Run {runLabel ?? 'this run'} withdraws an unanswered question 2 s after probing
                    starts and accepts no later answer. The probe summary records the outcome. Tests
                    and the scan were not affected. The next Deep run asks again.
                  </p>
                </div>
              </div>
            ) : (
              <span />
            )}
          </ViewTransition>
          <p className="text-small text-text-3">Origin that receives probe requests</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-card border border-line-2 bg-bg-0 px-4 py-2.5">
            <span className="font-mono text-[14px] text-text" data-testid="probe-origin">
              {request.origin}
            </span>
            <span className="rounded-chip bg-bg-3 px-1.5 py-px font-mono text-[11px] text-text-2">
              {reused ? (serviceTag ?? 'reused') : request.kind}
            </span>
            {host?.kind === 'loopback' ? (
              <span className="ml-auto flex items-center gap-1.5 text-small text-text-2">
                <CheckIcon aria-hidden className="size-3.5 text-passed" strokeWidth={2.2} />
                Loopback · <span className="font-mono">{host.host}</span>
              </span>
            ) : null}
          </div>
          <p className="mt-2 text-small text-text-3">
            {preRun
              ? 'From the attach URL on the Dashboard. Other origins the run finds are not probed unless asked about separately.'
              : 'This answer covers this origin only. The run decides every other origin on its own, and the probe summary records each decision.'}
          </p>

          <div className="mt-4 grid gap-2 min-[640px]:grid-cols-[repeat(3,minmax(0,1fr))]">
            {FACTS.map(({ Icon, title, body }) => (
              <div key={title} className="flex gap-2.5 rounded-card bg-bg-2 px-3.5 py-3">
                <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-text-2" />
                <div className="text-small">
                  <p className="font-semibold text-text">{title}</p>
                  <p className="mt-0.5 text-text-2">{body}</p>
                </div>
              </div>
            ))}
            <div className="flex gap-2.5 rounded-card bg-bg-2 px-3.5 py-3">
              <TagIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-text-2" />
              <div className="text-small">
                <p className="font-semibold text-text">Marked requests</p>
                <p className="mt-0.5 text-text-2">
                  Header <span className="font-mono text-text">x-verdict-probe</span> and a
                  Verdict-Probe user agent
                </p>
              </div>
            </div>
          </div>

          <div className="mt-4 overflow-hidden rounded-card bg-bg-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line px-4 py-3">
              <p className="font-semibold text-text">
                {probes.length === PROBES.length ? 'Six probes' : `${String(probes.length)} probes`}
                , at most {String(PROBE_REQUEST_CAP)} requests in total
              </p>
              <p className="text-small text-text-3">run after the scan, one request at a time</p>
            </div>
            <ul>
              {probes.map(({ info, cap }) => (
                <li
                  key={info.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto_56px] items-start gap-x-4 border-b border-line px-4 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="font-semibold text-text">{info.label}</p>
                    <p className="mt-0.5 text-small text-text-2">{info.description}</p>
                  </div>
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {info.methods.map((method) => (
                      <MethodTag key={method}>{method}</MethodTag>
                    ))}
                  </div>
                  <div className="text-right">
                    <p className="font-mono text-text tabular-nums">
                      ≤ {String(info.unit === 'attempts' ? request.loginAttempts : cap)}
                    </p>
                    <p className="text-small text-text-3">{info.unit}</p>
                  </div>
                </li>
              ))}
            </ul>
            <p className="flex gap-2 px-4 py-3 text-small text-text-2">
              <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0 text-text-3" />
              <span>
                <span className="text-text">
                  GET and HEAD only. POST goes only to this app’s own login and logout forms.
                </span>{' '}
                Never PUT, PATCH, DELETE or an API POST. The {String(PROBE_REQUEST_CAP)} requests
                are shared by every origin authorised in this run.
              </span>
            </p>
          </div>

          <ul className="mt-4 space-y-2.5 text-[13px] leading-5 text-text-3">
            <li className="flex gap-2.5">
              <UserIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                After all tests, the session probe signs in and out once with the configured test
                account. The rate-limit probe tries {String(request.loginAttempts)} logins as a
                synthetic user,{' '}
                <span className="font-mono text-text-2">verdict-probe-…@example.invalid</span>,
                never your account.
              </span>
            </li>
            <li className="flex gap-2.5">
              <WarningIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                The rate-limit probe runs last and stops at the first sign of a limit. If the app
                locks out by address, logins from this machine may be slowed for a while.
              </span>
            </li>
          </ul>
          {error === null ? null : (
            <p role="alert" className="mt-3 text-small text-failed">
              {error}
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}
