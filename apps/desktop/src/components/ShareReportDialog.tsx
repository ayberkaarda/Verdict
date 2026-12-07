import { useEffect, useRef } from 'react';
import { Presence } from '../motion/Presence';
import { ViewTransition } from '../motion/ViewTransition';
import {
  SHARE_STEPS,
  type ShareState,
  fileSize,
  shareFailureTitle,
  shortPath,
  useShare,
} from '../ui/share';
import { Button } from './Button';
import { CopyButton } from './CopyButton';
import { Dialog } from './Dialog';
import {
  CheckCircleIcon,
  CheckIcon,
  CrossIcon,
  FolderIcon,
  ShareIcon,
  ShieldIcon,
  SpinnerIcon,
} from './icons';
import { ProgressBar } from './primitives';

const FILE_NOTE = {
  'report.html': 'Opens in any browser, offline',
  'report.json': 'Same content, for scripts and CI',
} as const;

type View = Pick<
  ShareState,
  'view' | 'request' | 'destination' | 'step' | 'result' | 'failure' | 'picking'
>;

function headOf(state: View): { title: string; lead: string } {
  const label = state.request?.runLabel ?? '';
  switch (state.view) {
    case 'explain':
      return {
        title: `Share a read-only report of run ${label}`,
        lead: 'Verdict writes a redacted copy of this report as a static HTML page and a JSON file in one new folder. Anyone can open it without Verdict.',
      };
    case 'building':
      return {
        title: 'Building the report',
        lead: 'Every text field goes through the redactor before it is written. Nothing leaves this computer.',
      };
    case 'done':
      return {
        title: 'Report ready to share',
        lead: 'Send the folder as it is. It holds no raw logs, evidence files or secrets.',
      };
    case 'failed':
      return {
        title:
          state.failure === null ? 'The report was not built' : shareFailureTitle(state.failure),
        lead: 'Nothing was written: a failed build leaves no partial folder behind.',
      };
  }
}

function Explain({ state, onChange }: { state: View; onChange: () => void }) {
  return (
    <div className="flex flex-col gap-3.5">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-card bg-bg-2 px-3.5 py-3">
          <span className="flex items-center gap-1.5 text-label font-semibold tracking-[0.06em] text-passed uppercase">
            <CheckIcon className="size-3" strokeWidth={2.6} />
            Included
          </span>
          <ul className="flex flex-col gap-1.5 text-small leading-[18px] text-text">
            <li>Summary, health score and sub-scores</li>
            <li>Tests with steps, status and failure reasons</li>
            <li>Findings with redacted excerpts and suggested fixes</li>
            <li>Run settings: mode, model names, timings</li>
          </ul>
        </div>
        <div className="flex flex-col gap-2 rounded-card bg-bg-2 px-3.5 py-3">
          <span className="flex items-center gap-1.5 text-label font-semibold tracking-[0.06em] text-text-2 uppercase">
            <CrossIcon className="size-3" strokeWidth={2.6} />
            Never included
          </span>
          <ul className="flex flex-col gap-1.5 text-small leading-[18px] text-text-2">
            <li>Raw logs: live log, server output, browser console</li>
            <li>Evidence files: screenshots, traces, HTTP exchanges</li>
            <li>API keys, test credentials, cookies and tokens</li>
            <li>Source files beyond the excerpts in findings</li>
          </ul>
        </div>
      </div>
      <p className="flex items-start gap-2.5 text-small leading-[18px] text-text-2">
        <ShieldIcon className="mt-px size-3.5 shrink-0 text-text-3" />
        <span>
          Redacted with the same rules as exports: a value that looks like a key, password or token
          becomes <span className="font-mono text-text">[REDACTED]</span> before anything is
          written. The HTML page is static and loads nothing from the network.
        </span>
      </p>
      <div className="flex flex-col gap-1.5">
        <span className="text-small font-medium text-text-2">Save to</span>
        <div className="flex flex-wrap gap-2">
          <span
            className={`flex h-[34px] min-w-0 flex-[1_1_300px] items-center truncate rounded-control border border-line-2 bg-bg-0 px-3 font-mono text-mono ${state.destination === null ? 'text-text-3' : 'text-text'}`}
            title={state.destination ?? undefined}
            data-testid="share-destination"
          >
            {state.destination ?? 'No folder chosen yet'}
          </span>
          <Button
            variant="secondary"
            busy={state.picking}
            onClick={onChange}
            data-testid="share-change-folder"
          >
            {state.destination === null ? 'Choose…' : 'Change…'}
          </Button>
        </div>
        <span className="text-small text-text-3">
          A new folder named after the run is created inside it.
        </span>
      </div>
    </div>
  );
}

function Building({ step }: { step: number }) {
  return (
    <div className="flex flex-col gap-3.5">
      <ProgressBar
        fraction={step / SHARE_STEPS.length}
        label="Building the report"
        valueNow={step}
        valueMax={SHARE_STEPS.length}
        motion="step"
      />
      <ol className="flex flex-col overflow-hidden rounded-card bg-bg-2">
        {SHARE_STEPS.map((label, index) => {
          const done = index < step;
          const active = index === step;
          return (
            <li
              key={label}
              className={`status-colour grid grid-cols-[18px_minmax(0,1fr)] items-center gap-x-3 px-3.5 py-2.5 ${index === 0 ? '' : 'border-t border-line'} ${index <= step ? 'text-text' : 'text-text-3'}`}
              data-state={done ? 'done' : active ? 'active' : 'pending'}
            >
              <span className="grid size-[18px] place-items-center">
                {done ? (
                  <CheckIcon className="size-3.5 text-passed" strokeWidth={2.6} />
                ) : active ? (
                  <SpinnerIcon className="size-3.5 animate-spin text-accent" strokeWidth={2.4} />
                ) : (
                  <span className="size-2 rounded-full border-[1.5px] border-text-3" />
                )}
              </span>
              <span>{label}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Done({ state }: { state: View }) {
  if (state.result === null) {
    return null;
  }
  const { directory, files } = state.result;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span className="text-small text-text-3">Folder</span>
        <div className="flex items-center gap-2.5 rounded-card border border-line-2 bg-bg-0 px-3 py-2.5">
          <FolderIcon className="size-4 shrink-0 text-text-3" />
          <span
            className="min-w-0 flex-1 font-mono text-[13px] break-all text-text"
            data-testid="share-directory"
          >
            {directory}
          </span>
        </div>
      </div>
      <ul className="overflow-hidden rounded-card bg-bg-2">
        {files.map((file, index) => (
          <li
            key={file.name}
            className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-3.5 py-2.5 ${index === 0 ? '' : 'border-t border-line'}`}
          >
            <span className="flex flex-col">
              <span className="font-mono text-[13px]">{file.name}</span>
              <span className="text-small text-text-3">{FILE_NOTE[file.name]}</span>
            </span>
            <span className="font-mono text-mono text-text-2 tabular-nums">
              {fileSize(file.bytes)}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-1.5">
        <span className="inline-flex h-[22px] items-center rounded-chip bg-bg-3 px-2 text-small text-text-2">
          0 log lines
        </span>
        <span className="inline-flex h-[22px] items-center rounded-chip bg-bg-3 px-2 text-small text-text-2">
          0 evidence files
        </span>
      </div>
    </div>
  );
}

function Failed({ state }: { state: View }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-card border border-failed/35 bg-failed/8 px-3.5 py-3"
      data-testid="share-failed"
    >
      <CrossIcon className="mt-0.5 size-4 shrink-0 text-failed" strokeWidth={2.2} />
      <span className="min-w-0 text-small leading-[18px] text-text-2">
        {state.failure?.message ?? 'The engine did not answer.'}
      </span>
    </div>
  );
}

/** The dialog body for one state (static, so tests render every state). */
export function ShareReportBody({ state, onChange }: { state: View; onChange: () => void }) {
  switch (state.view) {
    case 'explain':
      return <Explain state={state} onChange={onChange} />;
    case 'building':
      return <Building step={state.step} />;
    case 'done':
      return <Done state={state} />;
    case 'failed':
      return <Failed state={state} />;
  }
}

/**
 * Share report (SPEC §9.8, DESIGN.md "Share report"): explain what is and is not included, build
 * the redacted bundle, then show where it is. One host for the run view and History rows.
 */
export function ShareReportHost() {
  const state = useShare((s) => s);
  const primary = useRef<HTMLButtonElement>(null);
  const head = headOf(state);
  const tone =
    state.view === 'done' ? 'passed' : state.view === 'failed' ? 'failed' : ('accent' as const);

  const footer =
    state.view === 'building' ? (
      <>
        <span className="text-small text-text-3 tabular-nums">
          Step {Math.min(state.step + 1, SHARE_STEPS.length)} of {SHARE_STEPS.length}
        </span>
        <span className="flex-1" />
      </>
    ) : state.view === 'done' && state.result !== null ? (
      <>
        <span className="text-small text-text-3">2 files · nothing uploaded</span>
        <span className="flex-1" />
        <Button variant="secondary" onClick={state.close} data-testid="share-close">
          Close
        </Button>
        <CopyButton
          text={state.result.directory}
          label="Copy folder path"
          variant="primary"
          size="md"
          testId="share-copy-path"
        />
      </>
    ) : (
      <>
        <span className="text-small text-text-3">
          {state.view === 'failed' ? '' : '2 files · nothing is uploaded'}
        </span>
        <span className="flex-1" />
        <Button variant="secondary" onClick={state.close} data-testid="share-cancel">
          Cancel
        </Button>
        {state.view === 'failed' && state.failure?.code === 'invalid_destination' ? (
          <Button
            ref={primary}
            variant="primary"
            busy={state.picking}
            onClick={() => {
              void state.chooseFolder();
            }}
          >
            Choose another folder…
          </Button>
        ) : state.view === 'failed' && state.failure?.code === 'not_found' ? null : (
          <Button
            ref={primary}
            variant="primary"
            icon={<ShareIcon />}
            disabled={state.picking}
            onClick={() => {
              void state.build();
            }}
            data-testid="share-build"
          >
            {state.view === 'failed' ? 'Try again' : 'Build report'}
          </Button>
        )}
      </>
    );

  return (
    <>
      <Dialog
        open={state.open}
        onClose={state.close}
        dismissible={state.view !== 'building'}
        icon={
          state.view === 'done' ? (
            <CheckIcon className="size-5" />
          ) : (
            <ShareIcon className="size-5" />
          )
        }
        iconTone={tone}
        title={head.title}
        description={head.lead}
        width={640}
        initialFocus={primary}
        focusKey={state.view}
        testId="share-dialog"
        footer={footer}
      >
        <div className="mt-[18px]">
          <ViewTransition viewKey={state.view}>
            <ShareReportBody
              state={state}
              onChange={() => {
                void state.chooseFolder();
              }}
            />
          </ViewTransition>
        </div>
      </Dialog>
      <ShareToast />
    </>
  );
}

/** "Report saved" after the dialog closed on a built report; leaves by itself after a while. */
function ShareToast() {
  const toast = useShare((s) => s.toast);
  const dismiss = useShare((s) => s.dismissToast);
  useEffect(() => {
    if (toast === null) {
      return undefined;
    }
    const timer = setTimeout(dismiss, 8000);
    return () => {
      clearTimeout(timer);
    };
  }, [toast, dismiss]);
  return (
    <div
      role="status"
      className="pointer-events-none fixed right-6 bottom-6 z-40 w-[min(420px,calc(100vw-48px))]"
    >
      <Presence show={toast !== null} className="pointer-events-auto">
        {toast === null ? null : (
          <div
            className="flex items-center gap-3 rounded-panel border border-line-2 bg-bg-2 px-3.5 py-3 shadow-dialog"
            data-testid="share-toast"
          >
            <CheckCircleIcon className="size-4 shrink-0 text-passed" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-semibold">Report of run {toast.runLabel} saved</span>
              <span className="truncate font-mono text-mono text-text-3" title={toast.directory}>
                {shortPath(toast.directory, 1)}
              </span>
            </span>
            <CopyButton text={toast.directory} label="Copy path" />
            <Button
              variant="ghost"
              size="sm"
              aria-label="Dismiss"
              icon={<CrossIcon />}
              onClick={dismiss}
            />
          </div>
        )}
      </Presence>
    </div>
  );
}
