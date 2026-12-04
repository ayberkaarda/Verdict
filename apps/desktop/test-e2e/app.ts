import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpDriver, type PageDriver, WebDriverDriver, waitFor } from './driver';

export const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

/** The E2E build of the shell (`cargo build -p verdict-desktop --features e2e`). */
export const appBinary = join(
  repoRoot,
  'target',
  'e2e',
  'debug',
  process.platform === 'win32' ? 'verdict-desktop.exe' : 'verdict-desktop',
);

/** The workspace CLI the development sidecar runs. */
export const cliEntry = join(repoRoot, 'packages', 'cli', 'dist', 'main.js');

const logDir = join(repoRoot, '.orchestra', 'logs');

export interface RunningApp {
  driver: PageDriver;
  /** The data directory handed to the engine (`--data-dir`). */
  dataDir: string;
  /** The app origin the renderer is served from. */
  origin: string;
  /**
   * The shell's visible top-level windows as `class|title` (Windows), or `undefined` where the
   * platform offers no check (under Xvfb nothing reaches a real screen anyway).
   */
  visibleWindows(): string[] | undefined;
  stop(): Promise<void>;
}

/**
 * tao's internal event-target window: a 16x16 layered, fully transparent, click-through
 * window that Windows reports as "visible" although nothing is ever drawn.
 */
const TAO_EVENT_TARGET = 'Tao Thread Event Target';

/** Lists the visible top-level windows of `pid` through user32 (Windows only). */
function visibleTopLevelWindows(pid: number): string[] {
  const script = `
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class VerdictWindows {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
}
'@
[VerdictWindows]::EnumWindows({ param($h, $l)
  $owner = 0; [void][VerdictWindows]::GetWindowThreadProcessId($h, [ref]$owner)
  if ($owner -eq ${String(pid)} -and [VerdictWindows]::IsWindowVisible($h)) {
    $title = New-Object System.Text.StringBuilder 256; [void][VerdictWindows]::GetWindowText($h, $title, 256)
    $class = New-Object System.Text.StringBuilder 256; [void][VerdictWindows]::GetClassName($h, $class, 256)
    [Console]::WriteLine("$class|$title")
  }
  $true }, [IntPtr]::Zero) | Out-Null
`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith(`${TAO_EVENT_TARGET}|`));
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('no port'));
        } else {
          resolvePort(address.port);
        }
      });
    });
  });
}

function logStream(name: string) {
  mkdirSync(logDir, { recursive: true });
  return createWriteStream(join(logDir, name));
}

function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveStop) => {
    child.once('exit', () => {
      resolveStop();
    });
    if (process.platform === 'win32' && child.pid !== undefined) {
      // The whole tree: WebView2 helpers and the sidecar (whose job dies with the shell).
      try {
        execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } catch {
        child.kill();
      }
    } else {
      child.kill('SIGTERM');
    }
  });
}

/**
 * Prepares the shared test database: the CLI opens and migrates it in `dataDir`, exactly the
 * file the sidecar opens later.
 */
export function prepareDatabase(dataDir: string): { filePath: string; tables: string[] } {
  const output = execFileSync(process.execPath, [cliEntry, 'db', 'check', '--data-dir', dataDir], {
    encoding: 'utf8',
  });
  return JSON.parse(output) as { filePath: string; tables: string[] };
}

/** Starts the E2E build with a hidden window and connects the platform's page driver. */
export async function launchApp(dataDir: string): Promise<RunningApp> {
  if (!existsSync(appBinary)) {
    throw new Error(`${appBinary} is missing: run \`pnpm test:e2e\` (it builds it first)`);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'verdict-e2e-webview-'));
  const env = {
    ...process.env,
    VERDICT_E2E_DATA_DIR: dataDir,
    // A fresh WebView2 profile, so no stored permission decision can answer for the shell.
    WEBVIEW2_USER_DATA_FOLDER: scratch,
  };

  if (process.platform === 'win32') {
    const port = await freePort();
    const app = spawn(appBinary, [], {
      env: { ...env, VERDICT_E2E_CDP_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const log = logStream('e2e-app-windows.log');
    app.stdout.pipe(log);
    app.stderr.pipe(log);
    const endpoint = `http://127.0.0.1:${String(port)}`;
    await waitFor(
      'the WebView2 debugging endpoint',
      async () => (await fetch(`${endpoint}/json/version`)).ok,
      (ok) => ok,
      90_000,
    );
    const origin = 'http://tauri.localhost';
    const driver = await CdpDriver.connect(endpoint, origin);
    const pid = app.pid;
    if (pid === undefined) {
      throw new Error('the app did not start');
    }
    return {
      driver,
      dataDir,
      origin,
      visibleWindows: () => visibleTopLevelWindows(pid),
      stop: async () => {
        await driver.close().catch(() => undefined);
        await stopProcess(app);
        rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  }

  // Linux: tauri-driver (WebKitWebDriver) under Xvfb (`xvfb-run pnpm test:e2e`).
  const port = await freePort();
  const nativePort = await freePort();
  const tauriDriver = spawn(
    process.env['TAURI_DRIVER'] ?? 'tauri-driver',
    ['--port', String(port), '--native-port', String(nativePort)],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const log = logStream('e2e-app-linux.log');
  tauriDriver.stdout.pipe(log);
  tauriDriver.stderr.pipe(log);
  const endpoint = `http://127.0.0.1:${String(port)}`;
  await waitFor(
    'tauri-driver',
    async () => (await fetch(`${endpoint}/status`)).ok,
    (ok) => ok,
    30_000,
  );
  const driver = await WebDriverDriver.connect(endpoint, appBinary);
  return {
    driver,
    dataDir,
    origin: 'tauri://localhost',
    visibleWindows: () => undefined,
    stop: async () => {
      await driver.close().catch(() => undefined);
      await stopProcess(tauriDriver);
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
