/**
 * Development-only system backend for the headless preview and tests: first-run provisioning with
 * a simulated Chromium download, a sample trust and consent history, and report sharing. Not used
 * inside the desktop shell.
 */
import type {
  BrowserStatus,
  ConsentHistoryEntry,
  HostToolStatus,
  ProvisioningProgressParams,
  ProvisioningStatus,
  ShellReportShareResult,
  SystemBackend,
} from '../engine/system-backend';
import { DEMO_PROJECT_PATH } from './demo-run';

export const DEMO_CHROMIUM_VERSION = '141.0.7390.37';
export const DEMO_BROWSER_BYTES = 172_400_000;
export const DEMO_REPORTS_FOLDER = 'C:\\Users\\demo\\Documents\\Verdict reports';

export interface DemoSystemOptions {
  /** Node.js and a package manager on this computer (default true). */
  node?: boolean;
  /** The test browser at start (default installed). */
  browser?: 'installed' | 'missing';
  /** How a started download ends (default complete). */
  download?: 'complete' | 'fail';
  /** Bytes where a failing download stops. */
  failAtBytes?: number;
  tickMs?: number;
  bytesPerTick?: number;
  /** The trust and consent history; `empty` for none. Default: a sample of every kind. */
  history?: readonly ConsentHistoryEntry[] | 'empty';
  /** Answer of the engine's share; `not_found` for runs `storedRuns` does not contain. */
  share?: 'ok' | 'invalid_destination' | 'write_failed';
  /** Runs the engine's share knows; default every run id. */
  storedRuns?: (runId: string) => boolean;
  shareDelayMs?: number;
  /** The shell's folder picker's answer (default: the reports folder). */
  pickFolder?: () => string | null;
  /** The folder the shell remembers from an earlier share (default none). */
  shareFolder?: string;
  now?: () => number;
}

export interface DemoSystemBackend extends SystemBackend {
  /** Whether Node.js is on this computer now (managed launch is refused without it). */
  nodeFound: () => boolean;
  setNode: (found: boolean) => void;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A sample of every kind and decision, newest first, relative to `now`. */
export function demoConsentHistory(now: number): ConsentHistoryEntry[] {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  const at = (days: number, h: number, m: number, s: number) =>
    today - days * DAY + h * HOUR + m * MIN + s * 1000;
  // Today's entries sit shortly before `now`, never before midnight.
  const ago = (minutes: number, seconds: number) =>
    Math.max(today + seconds * 1000, now - minutes * MIN - seconds * 1000);
  const entry = (
    id: string,
    when: number,
    kind: ConsentHistoryEntry['kind'],
    decision: ConsentHistoryEntry['decision'],
    target: { path?: string; origin?: string; action?: ConsentHistoryEntry['action'] },
    runId: string | null = null,
  ): ConsentHistoryEntry => ({
    id,
    at: Math.min(when, now - 1000),
    kind,
    decision,
    path: target.path ?? null,
    origin: target.origin ?? null,
    action: target.action ?? null,
    runId,
  });
  return [
    entry(
      'ch-15',
      ago(14, 58),
      'probe_authorisation',
      'granted',
      { origin: 'http://localhost:5173' },
      '46',
    ),
    entry('ch-14', ago(52, 13), 'mcp_approval', 'granted', {
      path: DEMO_PROJECT_PATH,
      action: 'managed_launch',
    }),
    entry('ch-13', ago(97, 9), 'cloud_consent', 'revoked', {
      origin: 'https://api.openai.com',
    }),
    entry(
      'ch-12',
      at(1, 16, 20, 2),
      'probe_authorisation',
      'declined',
      { origin: 'http://localhost:4100' },
      '45',
    ),
    entry(
      'ch-11',
      at(1, 9, 12, 30),
      'audit_consent',
      'granted',
      { path: DEMO_PROJECT_PATH, origin: 'https://registry.npmjs.org' },
      '44',
    ),
    entry('ch-10', at(1, 9, 11, 55), 'workspace_trust', 'revoked', {
      path: 'D:\\work\\atlas-admin',
    }),
    entry('ch-9', at(5, 13, 40, 12), 'mcp_approval', 'declined', {
      path: 'D:\\work\\relay-chat',
      action: 'deep_run',
    }),
    entry('ch-8', at(5, 13, 5, 41), 'audit_consent', 'revoked', {
      path: 'D:\\work\\relay-chat',
      origin: 'https://registry.npmjs.org',
    }),
    entry('ch-7', at(5, 10, 15, 0), 'workspace_trust', 'granted', {
      path: 'D:\\work\\atlas-admin',
    }),
    entry('ch-6', at(10, 15, 2, 18), 'cloud_consent', 'granted', {
      origin: 'https://api.openai.com',
    }),
    entry('ch-5', at(10, 15, 1, 3), 'cloud_consent', 'granted', {
      origin: 'https://api.anthropic.com',
    }),
    entry('ch-4', at(10, 14, 58, 40), 'workspace_trust', 'granted', { path: DEMO_PROJECT_PATH }),
    entry('ch-3', at(10, 14, 50, 21), 'workspace_trust', 'granted', {
      path: 'D:\\work\\pocket-ledger',
    }),
    entry('ch-2', at(12, 9, 30, 0), 'workspace_trust', 'granted', {
      path: 'D:\\sites\\fieldnotes-blog',
    }),
    entry('ch-1', at(12, 9, 20, 0), 'workspace_trust', 'granted', { path: 'D:\\work\\relay-chat' }),
  ];
}

const cursorOf = (entry: ConsentHistoryEntry): string => `${String(entry.at)}:${entry.id}`;

export function createDemoSystemBackend(options: DemoSystemOptions = {}): DemoSystemBackend {
  const now = options.now ?? Date.now;
  let node = options.node ?? true;
  let browser: BrowserStatus = {
    state: options.browser === 'missing' ? 'missing' : 'installed',
    location: 'app_data',
    expectedVersion: DEMO_CHROMIUM_VERSION,
    installedVersion: options.browser === 'missing' ? null : DEMO_CHROMIUM_VERSION,
    downloadId: null,
  };
  const tickMs = options.tickMs ?? 250;
  const perTick = options.bytesPerTick ?? 2_600_000;
  const failAt = options.failAtBytes ?? 61_000_000;
  const handlers = new Set<(progress: ProvisioningProgressParams) => void>();
  const emit = (progress: ProvisioningProgressParams) => {
    for (const handler of handlers) {
      handler(progress);
    }
  };
  let downloads = 0;
  let running: { id: string; timer: ReturnType<typeof setInterval>; bytes: number } | null = null;
  const history =
    options.history === 'empty' ? [] : [...(options.history ?? demoConsentHistory(now()))];

  const tools = (): HostToolStatus[] =>
    node
      ? [
          {
            name: 'node',
            found: true,
            path: 'C:\\Program Files\\nodejs\\node.exe',
            version: '22.12.0',
          },
          {
            name: 'npm',
            found: true,
            path: 'C:\\Program Files\\nodejs\\npm.cmd',
            version: '10.9.2',
          },
          {
            name: 'pnpm',
            found: true,
            path: 'C:\\Users\\demo\\AppData\\Local\\pnpm\\pnpm.exe',
            version: '9.15.0',
          },
          { name: 'yarn', found: false },
          { name: 'bun', found: false },
        ]
      : [
          { name: 'node', found: false },
          { name: 'npm', found: false },
          { name: 'pnpm', found: false },
          { name: 'yarn', found: false },
          { name: 'bun', found: false },
        ];

  const stop = () => {
    if (running !== null) {
      clearInterval(running.timer);
      running = null;
    }
    browser = {
      ...browser,
      state: browser.installedVersion === null ? 'missing' : 'installed',
      downloadId: null,
    };
  };

  // The shell's remembered share folder (`shell.runs.share` / `shell.runs.shareFolder`).
  let shareFolder: string | null = options.shareFolder ?? null;

  return {
    kind: 'demo',
    nodeFound: () => node,
    setNode(found) {
      node = found;
    },
    provisioningStatus(): Promise<ProvisioningStatus> {
      return Promise.resolve({
        tools: tools(),
        browser: { ...browser },
        managedLaunch: node,
        checkedAt: now(),
      });
    },
    installBrowser() {
      if (browser.installedVersion !== null) {
        return Promise.resolve({ ok: true, downloadId: null, alreadyInstalled: true });
      }
      if (running !== null) {
        return Promise.resolve({ ok: true, downloadId: running.id, alreadyInstalled: false });
      }
      downloads += 1;
      const id = `dl-${String(downloads)}`;
      const timer = setInterval(() => {
        if (running === null) {
          return;
        }
        running.bytes = Math.min(DEMO_BROWSER_BYTES, running.bytes + perTick);
        const { bytes } = running;
        if (options.download === 'fail' && bytes >= failAt) {
          stop();
          emit({
            downloadId: id,
            phase: 'failed',
            bytes: failAt,
            total: DEMO_BROWSER_BYTES,
            message: 'the connection was reset',
          });
          return;
        }
        if (bytes >= DEMO_BROWSER_BYTES) {
          stop();
          browser = { ...browser, state: 'installed', installedVersion: DEMO_CHROMIUM_VERSION };
          emit({ downloadId: id, phase: 'done', bytes, total: DEMO_BROWSER_BYTES });
          return;
        }
        emit({ downloadId: id, phase: 'downloading', bytes, total: DEMO_BROWSER_BYTES });
      }, tickMs);
      running = { id, timer, bytes: 0 };
      browser = { ...browser, state: 'downloading', downloadId: id };
      queueMicrotask(() => {
        emit({ downloadId: id, phase: 'resolving', bytes: 0, total: null });
      });
      return Promise.resolve({ ok: true, downloadId: id, alreadyInstalled: false });
    },
    cancelBrowser(downloadId) {
      if (running?.id !== downloadId) {
        return Promise.resolve(false);
      }
      const bytes = running.bytes;
      stop();
      emit({ downloadId, phase: 'cancelled', bytes, total: DEMO_BROWSER_BYTES });
      return Promise.resolve(true);
    },
    onProvisioningProgress(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    listConsentHistory({ kind, limit, cursor }) {
      const all = kind === undefined ? history : history.filter((entry) => entry.kind === kind);
      const from =
        cursor === undefined ? 0 : all.findIndex((entry) => cursorOf(entry) === cursor) + 1;
      const size = limit ?? 50;
      const entries = all.slice(from, from + size);
      const last = entries.at(-1);
      return Promise.resolve({
        entries,
        nextCursor: from + size < all.length && last !== undefined ? cursorOf(last) : null,
      });
    },
    shareRun(runId, { chooseFolder }) {
      const folder =
        chooseFolder || shareFolder === null
          ? options.pickFolder === undefined
            ? DEMO_REPORTS_FOLDER
            : options.pickFolder()
          : shareFolder;
      if (folder === null) {
        return Promise.resolve({
          ok: false,
          code: 'cancelled',
          message: 'No folder was chosen; nothing was written.',
          folder: null,
        });
      }
      const answer = (): ShellReportShareResult => {
        if (options.storedRuns !== undefined && !options.storedRuns(runId)) {
          return { ok: false, code: 'not_found', message: `Run ${runId} is not stored.`, folder };
        }
        if (options.share === 'invalid_destination') {
          if (shareFolder === folder) {
            shareFolder = null;
          }
          return {
            ok: false,
            code: 'invalid_destination',
            message: 'The folder does not exist or cannot be written.',
            folder,
          };
        }
        if (options.share === 'write_failed') {
          return {
            ok: false,
            code: 'write_failed',
            message: 'The disk is full. Nothing was left behind.',
            folder,
          };
        }
        shareFolder = folder;
        const directory = `${folder}\\verdict-report-${runId}`;
        return {
          ok: true,
          directory,
          files: [
            { name: 'report.html', path: `${directory}\\report.html`, bytes: 412_318 },
            { name: 'report.json', path: `${directory}\\report.json`, bytes: 188_204 },
          ],
          folder,
        };
      };
      const delay = options.shareDelayMs ?? 0;
      return delay <= 0
        ? Promise.resolve(answer())
        : new Promise((resolve) => {
            setTimeout(() => {
              resolve(answer());
            }, delay);
          });
    },
    shareFolder() {
      return Promise.resolve(shareFolder);
    },
  };
}
