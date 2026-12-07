import { type DownloadState, downloadActive, nodeFound } from '../engine/provisioning-store';
import type { HostToolStatus, ProvisioningStatus } from '../engine/system-backend';

/** Where to get Node.js; the app cannot open links, so it offers the address to copy. */
export const NODE_DOWNLOAD_URL = 'https://nodejs.org/en/download';

export type Tone = 'neutral' | 'accent' | 'passed' | 'warn' | 'failed';

export interface HostRowView {
  key: 'node' | 'pm' | 'engine';
  name: string;
  /** The line under the name; mono when it is a path. */
  sub: string;
  subMono: boolean;
  state: 'checking' | 'found' | 'missing' | 'bundled';
  status: string;
  statusMono: boolean;
}

const MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;

function versionText(version: string | null): string | null {
  if (version === null) {
    return null;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

function listText(items: readonly string[]): string {
  if (items.length <= 1) {
    return items.join('');
  }
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

const ENGINE_ROW: HostRowView = {
  key: 'engine',
  name: 'Engine runtime',
  sub: 'Bundled with Verdict. Attach mode needs nothing else.',
  subMono: false,
  state: 'bundled',
  status: 'Bundled',
  statusMono: false,
};

/** The three host rows of the first-run screen (DESIGN.md "First-run setup"). */
export function hostRows(status: ProvisioningStatus | null, checking: boolean): HostRowView[] {
  if (status === null || checking) {
    return [
      {
        key: 'node',
        name: 'Node.js',
        sub: 'Looking on PATH, skipping project folders and node_modules…',
        subMono: false,
        state: 'checking',
        status: 'Checking',
        statusMono: false,
      },
      {
        key: 'pm',
        name: 'Package manager',
        sub: 'npm, pnpm, yarn or bun, the one each project uses',
        subMono: false,
        state: 'checking',
        status: 'Checking',
        statusMono: false,
      },
      ENGINE_ROW,
    ];
  }
  const node = status.tools.find(
    (tool): tool is Extract<HostToolStatus, { found: true }> => tool.name === 'node' && tool.found,
  );
  const managers = MANAGERS.map((name) => status.tools.find((tool) => tool.name === name));
  const found = managers.filter(
    (tool): tool is Extract<HostToolStatus, { found: true }> => tool?.found === true,
  );
  const missing = MANAGERS.filter((name) => !found.some((tool) => tool.name === name));
  const nodeRow: HostRowView =
    node === undefined
      ? {
          key: 'node',
          name: 'Node.js',
          sub: 'Not on PATH outside a project folder',
          subMono: false,
          state: 'missing',
          status: 'Not found',
          statusMono: false,
        }
      : {
          key: 'node',
          name: 'Node.js',
          sub: node.path,
          subMono: true,
          state: 'found',
          status: versionText(node.version) ?? 'Found',
          statusMono: node.version !== null,
        };
  const pmRow: HostRowView =
    found.length === 0
      ? {
          key: 'pm',
          name: 'Package manager',
          sub: node === undefined ? 'None found. npm comes with Node.js.' : 'None found on PATH.',
          subMono: false,
          state: 'missing',
          status: 'Not found',
          statusMono: false,
        }
      : {
          key: 'pm',
          name: 'Package manager',
          sub: [
            `${listText(found.map((tool) => (tool.version === null ? tool.name : `${tool.name} ${tool.version}`)))} found`,
            missing.length === 0 ? null : `${listText(missing)} not installed`,
          ]
            .filter((part): part is string => part !== null)
            .join(' · '),
          subMono: false,
          state: 'found',
          status: `${String(found.length)} found`,
          statusMono: false,
        };
  return [nodeRow, pmRow, ENGINE_ROW];
}

export interface ChipView {
  label: string;
  tone: Tone;
}

export function hostChip(status: ProvisioningStatus | null, checking: boolean): ChipView {
  if (status === null || checking) {
    return { label: 'Checking…', tone: 'neutral' };
  }
  return status.managedLaunch
    ? { label: 'Ready', tone: 'passed' }
    : { label: 'Attach only', tone: 'warn' };
}

/** What the browser card shows: the download state wins while one is going on. */
export type BrowserCardState = 'idle' | 'cancelled' | 'running' | 'failed' | 'done';

export function browserCardState(
  status: ProvisioningStatus | null,
  download: DownloadState,
): BrowserCardState {
  if (downloadActive(download.phase)) {
    return 'running';
  }
  if (download.phase === 'failed') {
    return 'failed';
  }
  if (status?.browser.state === 'installed') {
    return 'done';
  }
  return download.phase === 'cancelled' ? 'cancelled' : 'idle';
}

export function browserChip(card: BrowserCardState): ChipView {
  switch (card) {
    case 'running':
      return { label: 'Downloading', tone: 'accent' };
    case 'failed':
      return { label: 'Failed', tone: 'failed' };
    case 'done':
      return { label: 'Ready', tone: 'passed' };
    case 'idle':
    case 'cancelled':
      return { label: 'Not downloaded', tone: 'neutral' };
  }
}

/** "84.2 MB" (decimal megabytes, one digit). */
export function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export interface ProgressView {
  /** 0..1 for the bar's scaleX; 0 while the size is unknown. */
  fraction: number;
  /** Whole percent, or `null` while the size is unknown. */
  percent: number | null;
  received: string;
  total: string | null;
  /** "10.4 MB/s · about 12 s left", or the phase in words. */
  detail: string;
}

/** Download progress in words and numbers; the rate is the average since the first sample. */
export function progressView(download: DownloadState): ProgressView {
  const { bytes, total } = download;
  const fraction = total === null || total === 0 ? 0 : Math.min(1, bytes / total);
  const percent = total === null || total === 0 ? null : Math.floor(fraction * 100);
  let detail: string;
  switch (download.phase) {
    case 'starting':
    case 'resolving':
      detail = 'Connecting…';
      break;
    case 'extracting':
      detail = 'Unpacking…';
      break;
    case 'verifying':
      detail = 'Checking the files…';
      break;
    case 'failed':
    case 'cancelled':
      detail = 'stopped';
      break;
    default: {
      const seconds =
        download.firstAt === null || download.lastAt === null
          ? 0
          : (download.lastAt - download.firstAt) / 1000;
      const rate = seconds >= 1 ? (bytes - download.firstBytes) / seconds : 0;
      if (rate <= 0) {
        detail = 'Downloading…';
        break;
      }
      const rateText = `${(rate / 1_000_000).toFixed(1)} MB/s`;
      detail =
        total === null
          ? rateText
          : `${rateText} · about ${String(Math.max(1, Math.ceil((total - bytes) / rate)))} s left`;
    }
  }
  return {
    fraction,
    percent,
    received: megabytes(bytes),
    total: total === null ? null : megabytes(total),
    detail,
  };
}

/** The headline of a failed download or a refused start. */
export function failureTitle(download: DownloadState): string {
  if (download.refusal === 'env_managed') {
    return 'The browser comes from PLAYWRIGHT_BROWSERS_PATH';
  }
  if (download.refusal === 'not_writable') {
    return 'Verdict cannot write to its app data folder';
  }
  const at = download.bytes > 0 ? ` at ${megabytes(download.bytes)}` : '';
  return download.message === null
    ? `Download failed${at}`
    : `Download failed${at}: ${download.message}`;
}

export interface SetupFooter {
  text: string;
  emphasis: boolean;
  /** The Dashboard can open: the browser is ready and the check finished. */
  ready: boolean;
  continueLabel: string;
}

export function setupFooter(
  status: ProvisioningStatus | null,
  checking: boolean,
  card: BrowserCardState,
): SetupFooter {
  const attachOnly = status !== null && !nodeFound(status);
  const continueLabel = attachOnly ? 'Continue in attach mode' : 'Open Dashboard';
  if (status === null || checking) {
    return {
      text: 'Checking this computer. The browser download can start meanwhile.',
      emphasis: false,
      ready: false,
      continueLabel,
    };
  }
  if (card !== 'done') {
    return {
      text: 'The Dashboard opens once the browser is ready.',
      emphasis: false,
      ready: false,
      continueLabel,
    };
  }
  return attachOnly || !status.managedLaunch
    ? {
        text: 'Attach mode only for now. Managed launch turns on by itself once Node.js is found.',
        emphasis: true,
        ready: true,
        continueLabel: 'Continue in attach mode',
      }
    : {
        text: 'Everything Verdict needs is in place.',
        emphasis: true,
        ready: true,
        continueLabel,
      };
}

/** Delay before re-reading a failed first status (attempt 0 is the first retry), or null to stop. */
export function statusRetryDelay(attempt: number): number | null {
  return attempt >= 5 ? null : Math.min(1000 * 2 ** attempt, 15000);
}
