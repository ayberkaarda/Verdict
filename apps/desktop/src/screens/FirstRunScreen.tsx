import type { ReactNode } from 'react';
import { Button } from '../components/Button';
import { CopyButton } from '../components/CopyButton';
import {
  ArrowIcon,
  BrowserIcon,
  CheckIcon,
  CpuIcon,
  CrossIcon,
  DashIcon,
  DownloadIcon,
  LogoMark,
  NodeIcon,
  PackageIcon,
  RefreshIcon,
  SpinnerIcon,
  WarningIcon,
} from '../components/icons';
import { ProgressBar, ToneChip } from '../components/primitives';
import {
  type DownloadState,
  type ProvisioningState,
  downloadActive,
  nodeFound,
  useProvisioning,
} from '../engine/provisioning-store';
import type { ProvisioningStatus } from '../engine/system-backend';
import { Presence } from '../motion/Presence';
import { ViewTransition } from '../motion/ViewTransition';
import {
  type BrowserCardState,
  type HostRowView,
  NODE_DOWNLOAD_URL,
  browserCardState,
  browserChip,
  failureTitle,
  hostChip,
  hostRows,
  megabytes,
  progressView,
  setupFooter,
} from '../ui/provisioning';

const ROW_ICON = { node: NodeIcon, pm: PackageIcon, engine: CpuIcon } as const;

const STATE_TONE = {
  checking: 'text-text-3',
  found: 'text-passed',
  missing: 'text-warn',
  bundled: 'text-passed',
} as const;

function HostRow({ row }: { row: HostRowView }) {
  const Glyph = ROW_ICON[row.key];
  return (
    <li
      className="grid grid-cols-[32px_minmax(0,1fr)_auto] items-start gap-x-3.5 border-t border-line px-[18px] py-3"
      data-testid={`host-${row.key}`}
      data-state={row.state}
    >
      <span className="grid size-8 place-items-center rounded-card bg-bg-2 text-text-2">
        <Glyph className="size-4" strokeWidth={1.9} />
      </span>
      <ViewTransition viewKey={row.state} className="min-w-0">
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="font-semibold">{row.name}</span>
          <span
            className={`text-small leading-[18px] break-words text-text-3 ${row.subMono ? 'font-mono' : ''}`}
          >
            {row.sub}
          </span>
        </span>
      </ViewTransition>
      <ViewTransition viewKey={row.state}>
        <span
          className={`inline-flex items-center gap-[7px] pt-px text-small whitespace-nowrap ${STATE_TONE[row.state]}`}
        >
          {row.state === 'checking' ? (
            <SpinnerIcon className="size-3.5 animate-spin" strokeWidth={2.4} />
          ) : row.state === 'missing' ? (
            <WarningIcon className="size-3.5" strokeWidth={2.4} />
          ) : (
            <CheckIcon className="size-3.5" strokeWidth={2.4} />
          )}
          <span
            className={`${row.statusMono ? 'font-mono' : ''} ${row.state === 'missing' ? 'text-warn' : row.state === 'checking' ? 'text-text-3' : 'text-text'}`}
          >
            {row.status}
          </span>
        </span>
      </ViewTransition>
    </li>
  );
}

function Card({
  titleId,
  title,
  chip,
  children,
}: {
  titleId: string;
  title: string;
  chip: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={titleId}
      className="overflow-hidden rounded-panel border border-line bg-bg-1"
    >
      <div className="flex flex-wrap items-center gap-3 px-[18px] pt-3.5 pb-1">
        <h2 id={titleId} className="text-[14px] leading-5 font-semibold">
          {title}
        </h2>
        <span className="ml-auto">{chip}</span>
      </div>
      {children}
    </section>
  );
}

/** Node.js is missing: managed launch is off, attach mode works (DESIGN.md "First-run setup"). */
function NodeMissingBlock({ checking, onCheck }: { checking: boolean; onCheck: () => void }) {
  return (
    <div
      className="mx-[18px] mb-4 flex items-start gap-3 rounded-card border border-warn/35 bg-warn/8 px-3.5 py-3"
      data-testid="first-run-node-missing"
    >
      <WarningIcon className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={2.2} />
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex flex-col gap-0.5">
          <span className="font-semibold">Managed launch is off: Node.js was not found</span>
          <span className="text-small leading-[18px] text-text-2">
            Install Node.js LTS, then check again. Until then, start your app yourself and attach
            Verdict to its URL. Attach mode works without Node.js on this computer.
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshIcon />}
            busy={checking}
            onClick={onCheck}
            data-testid="first-run-check-again"
          >
            Check again
          </Button>
          <CopyButton text={NODE_DOWNLOAD_URL} label="Copy Node.js download link" />
          <span className="font-mono text-mono text-text-3">nodejs.org/en/download</span>
        </div>
      </div>
    </div>
  );
}

function BrowserBody({
  card,
  download,
  cancelling,
  status,
  onStart,
  onCancel,
}: {
  card: BrowserCardState;
  download: DownloadState;
  cancelling: boolean;
  status: ProvisioningStatus | null;
  onStart: () => void;
  onCancel: () => void;
}) {
  if (card === 'idle' || card === 'cancelled') {
    return (
      <div className="flex flex-col gap-3">
        {card === 'cancelled' ? (
          <p role="status" className="flex items-center gap-2 text-small text-text-2">
            <DashIcon className="size-3.5" strokeWidth={2.2} />
            Download cancelled. The partial file was removed.
          </p>
        ) : null}
        <p className="max-w-[70ch] text-small leading-[18px] text-text-2">
          Downloaded once from Playwright’s browser download servers into Verdict’s own folder. It
          is used only for tests and is not a browser you browse with.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            icon={<DownloadIcon />}
            onClick={onStart}
            data-testid="download-chromium"
          >
            Download Chromium
          </Button>
          <span className="text-small text-text-3">
            Already provisioned? Set{' '}
            <span className="font-mono text-text-2">PLAYWRIGHT_BROWSERS_PATH</span> and restart.
          </span>
        </div>
      </div>
    );
  }
  if (card === 'done') {
    const version = status?.browser.installedVersion ?? null;
    return (
      <div
        role="status"
        className="flex items-center gap-2.5 rounded-card bg-bg-2 px-3 py-2.5"
        data-testid="browser-ready"
      >
        <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-passed/16 text-passed">
          <CheckIcon className="size-[13px]" strokeWidth={2.6} />
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="font-semibold">Chromium is ready</span>
          <span className="text-small text-text-3 tabular-nums">
            {[
              version === null ? null : `Chromium ${version}`,
              status?.browser.location === 'env'
                ? 'from PLAYWRIGHT_BROWSERS_PATH'
                : 'in Verdict’s folder',
            ]
              .filter((part): part is string => part !== null)
              .join(' · ')}
          </span>
        </span>
      </div>
    );
  }
  const view = progressView(download);
  const failed = card === 'failed';
  const refused = download.refusal !== null;
  return (
    <div className="flex flex-col gap-2.5">
      {refused ? null : (
        <>
          <ProgressBar
            fraction={view.fraction}
            label="Chromium download"
            valueNow={view.percent ?? undefined}
            tone={failed ? 'failed' : 'accent'}
          />
          <div className="flex flex-wrap items-baseline gap-3 tabular-nums">
            <span className="font-mono text-mono text-text" data-testid="download-bytes">
              {view.received}
              {view.total === null ? null : <span className="text-text-3"> of {view.total}</span>}
            </span>
            {view.percent === null ? null : (
              <span className="font-mono text-mono text-text">{view.percent} %</span>
            )}
            <span className="text-small text-text-3">{view.detail}</span>
            <span className="flex-1" />
            {downloadActive(download.phase) ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={download.downloadId === null || cancelling}
                aria-busy={cancelling}
                onClick={onCancel}
                data-testid="cancel-download"
              >
                Cancel
              </Button>
            ) : null}
          </div>
          {failed || download.message === null ? null : (
            <p role="alert" className="text-small text-failed" data-testid="download-notice">
              {download.message}
            </p>
          )}
        </>
      )}
      {failed ? (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-card border border-failed/35 bg-failed/8 px-3.5 py-3"
          data-testid="download-failed"
        >
          <CrossIcon className="mt-0.5 size-4 shrink-0 text-failed" strokeWidth={2.2} />
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <div className="flex flex-col gap-0.5">
              <span className="font-semibold">{failureTitle(download)}</span>
              <span className="text-small leading-[18px] text-text-2">
                {download.refusal === 'env_managed'
                  ? 'Verdict does not download into a folder it does not manage. Install the browser there, then restart Verdict.'
                  : download.refusal === 'not_writable'
                    ? (download.message ?? 'Check the folder’s permissions, then retry.')
                    : 'The partial file was removed. Check the network or a proxy, then retry. Tests need this browser, in attach mode too.'}
              </span>
            </div>
            {download.refusal === 'env_managed' ? null : (
              <div>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<RefreshIcon />}
                  onClick={onStart}
                  data-testid="retry-download"
                >
                  Retry download
                </Button>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * First-run setup (SPEC §1.2, DESIGN.md "First-run setup"): host tools for managed launch and the
 * test browser. Opens at start when the browser is missing or managed launch is not possible; the
 * Chromium download starts only on the user's click.
 */
export function FirstRunScreen() {
  const state = useProvisioning((current) => current);
  return <FirstRunView state={state} />;
}

/** The first-run screen for one provisioning state (static, so tests render every state). */
export function FirstRunView({
  state,
}: {
  state: Pick<
    ProvisioningState,
    'status' | 'check' | 'download' | 'refresh' | 'startDownload' | 'cancelDownload' | 'closeSetup'
  > & { cancelling?: boolean };
}) {
  const { status, download, refresh, startDownload, cancelDownload, closeSetup } = state;
  const cancelling = state.cancelling === true;
  const checking = state.check === 'checking';

  const rows = hostRows(status, checking);
  const chip = hostChip(status, checking);
  const card = browserCardState(status, download);
  const dlChip = browserChip(card);
  const footer = setupFooter(status, checking, card);
  const nodeMissing = status !== null && !nodeFound(status);
  const total = download.total ?? null;

  return (
    <div className="min-h-screen bg-bg-0 px-10 pt-12 pb-14" data-testid="first-run">
      <main className="mx-auto flex w-full max-w-[720px] flex-col gap-6">
        <div className="flex flex-col gap-4">
          <div className="grid size-10 place-items-center rounded-panel border border-line-2 bg-bg-1">
            <LogoMark className="size-[22px] text-accent" />
          </div>
          <div className="flex flex-col gap-1.5">
            <h1 className="text-[24px] leading-[30px] font-semibold tracking-[-0.01em]">
              Set up Verdict on this computer
            </h1>
            <p className="max-w-[62ch] text-[14px] leading-[22px] text-text-2">
              Verdict checks the tools it uses from this computer and downloads the browser it tests
              with. Nothing is installed outside Verdict’s own folder.
            </p>
          </div>
        </div>

        <Card
          titleId="first-run-host"
          title="Tools for managed launch"
          chip={
            <ToneChip tone={chip.tone} testId="host-chip">
              {chip.label}
            </ToneChip>
          }
        >
          <p className="max-w-[84ch] px-[18px] pb-3 text-small leading-[18px] text-text-3">
            Managed launch starts your project with its own scripts, so it needs Node.js and the
            project’s package manager on this computer. Copies inside a project folder are never
            used.
          </p>
          <ul aria-label="Host tools">
            {rows.map((row) => (
              <HostRow key={row.key} row={row} />
            ))}
          </ul>
          <Presence show={nodeMissing}>
            <NodeMissingBlock
              checking={checking}
              onCheck={() => {
                void refresh();
              }}
            />
          </Presence>
        </Card>

        <Card
          titleId="first-run-browser"
          title="Browser for tests"
          chip={
            <ToneChip tone={dlChip.tone} testId="browser-chip">
              {dlChip.label}
            </ToneChip>
          }
        >
          <div className="mt-2 grid grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-x-3.5 border-t border-line px-[18px] py-3">
            <span className="grid size-8 place-items-center rounded-card bg-bg-2 text-text-2">
              <BrowserIcon className="size-4" strokeWidth={1.9} />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-semibold">
                {status === null
                  ? 'Chromium for Playwright'
                  : `Chromium ${status.browser.expectedVersion} for Playwright`}
              </span>
              <span className="text-small leading-[18px] text-text-3">
                {status?.browser.location === 'env'
                  ? 'From PLAYWRIGHT_BROWSERS_PATH, managed outside Verdict'
                  : 'In Verdict’s app data folder'}
              </span>
            </span>
            <span className="font-mono text-mono whitespace-nowrap text-text-2 tabular-nums">
              {total === null ? '' : megabytes(total)}
            </span>
          </div>
          <div className="px-[18px] pt-1 pb-[18px]">
            <ViewTransition viewKey={card === 'failed' ? 'running' : card}>
              <BrowserBody
                card={card}
                download={download}
                cancelling={cancelling}
                status={status}
                onStart={() => {
                  void startDownload();
                }}
                onCancel={() => {
                  void cancelDownload();
                }}
              />
            </ViewTransition>
          </div>
        </Card>

        <div className="flex flex-wrap items-center gap-4 pt-1">
          <ViewTransition viewKey={footer.text} className="min-w-0 flex-[1_1_280px]">
            <p
              className={`text-small leading-[18px] ${footer.emphasis ? 'text-text-2' : 'text-text-3'}`}
              data-testid="first-run-footer"
            >
              {footer.text}
            </p>
          </ViewTransition>
          {footer.ready ? null : (
            <Button
              variant="ghost"
              onClick={() => {
                closeSetup(false);
              }}
              data-testid="first-run-later"
            >
              Set up later
            </Button>
          )}
          <Button
            variant={footer.ready ? 'primary' : 'secondary'}
            className="h-10 px-[18px] text-[14px]"
            disabled={!footer.ready}
            onClick={() => {
              closeSetup(true);
            }}
            data-testid="first-run-continue"
          >
            {footer.continueLabel}
            <ArrowIcon className="size-4" />
          </Button>
        </div>
      </main>
    </div>
  );
}
