import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

export async function freePort(): Promise<number> {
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

/** Bytes of a child's combined output kept in memory for failure reports. */
const OUTPUT_TAIL_BYTES = 16 * 1024;

/**
 * Sends a child's stdout and stderr to `.orchestra/logs/<name>` and keeps their tail in memory;
 * returns a reader for that tail.
 */
function captureOutput(child: ChildProcess, name: string): () => string {
  mkdirSync(logDir, { recursive: true });
  const log = createWriteStream(join(logDir, name));
  let tail = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      log.write(chunk);
      tail = (tail + chunk.toString('utf8')).slice(-OUTPUT_TAIL_BYTES);
    });
  }
  child.once('close', () => {
    log.end();
  });
  return () => tail;
}

/** Tracks a child's end (exit, or a failed spawn); returns a reader for the reason, if any. */
function watchExit(child: ChildProcess, name: string): () => string | undefined {
  let reason: string | undefined;
  child.once('error', (error) => {
    reason = `${name} could not be started: ${error.message}`;
  });
  child.once('exit', (code, signal) => {
    reason ??= `${name} exited with ${code === null ? `signal ${String(signal)}` : `code ${String(code)}`}`;
  });
  return () => reason;
}

export function stopProcess(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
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
 * What a failed Windows start leaves to look at: the host's integrity level (WebView2 150+
 * ignores `WEBVIEW2_*` environment overrides for an elevated host), the WebView2 runtime, its
 * policies, the WebView2 browser processes and their switches, and the profile directory.
 */
function windowsDiagnostics(pid: number | undefined, profile: string): string {
  const script = `
$ErrorActionPreference = 'Continue'
$label = & "$env:SystemRoot\\System32\\whoami.exe" /groups | Select-String -Pattern 'S-1-16-\\d+' | Select-Object -First 1
$levels = @{ 'S-1-16-4096' = 'Low'; 'S-1-16-8192' = 'Medium'; 'S-1-16-12288' = 'High (elevated)'; 'S-1-16-16384' = 'System' }
"host integrity: $(if ($label) { $sid = $label.Matches[0].Value; "$($levels[$sid]) $sid" } else { 'unknown' })"
$client = 'Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
foreach ($key in "HKLM:\\SOFTWARE\\WOW6432Node\\$client", "HKCU:\\Software\\$client") {
  $pv = (Get-ItemProperty -Path $key -Name pv -ErrorAction SilentlyContinue).pv
  "webview2 runtime at $($key): $(if ($pv) { $pv } else { 'none' })"
}
foreach ($key in 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2', 'HKCU:\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2') {
  if (Test-Path $key) { "policy $($key):"; Get-ChildItem -Path $key -Recurse | Out-String -Width 400 }
}
$app = Get-CimInstance Win32_Process -Filter "ProcessId=$env:VERDICT_DIAG_PID" -ErrorAction SilentlyContinue
"app process $($env:VERDICT_DIAG_PID): $(if ($app) { 'running' } else { 'gone' })"
$browsers = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'")
"msedgewebview2 processes: $($browsers.Count)"
$udf = $env:VERDICT_DIAG_PROFILE
$ours = $browsers | Where-Object {
  $_.CommandLine -notmatch '--type=' -and
  ($_.ParentProcessId -eq [int]$env:VERDICT_DIAG_PID -or $_.CommandLine.Contains($udf))
}
foreach ($browser in $ours) {
  "browser pid=$($browser.ProcessId) parent=$($browser.ParentProcessId): $($browser.CommandLine)"
}
"profile $($udf):"
if (Test-Path $udf) {
  Get-ChildItem -Path $udf -Depth 1 -Name | Select-Object -First 40 | ForEach-Object { "  $_" }
  Get-ChildItem -Path $udf -Recurse -Filter DevToolsActivePort -ErrorAction SilentlyContinue |
    ForEach-Object { "DevToolsActivePort ($($_.FullName)): $((Get-Content $_.FullName) -join ' ')" }
  $dumps = @(Get-ChildItem -Path $udf -Recurse -Filter *.dmp -ErrorAction SilentlyContinue)
  "crash dumps: $($dumps.Count)"
} else { '  (missing)' }
`;
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
      env: {
        ...process.env,
        VERDICT_DIAG_PID: String(pid ?? 0),
        VERDICT_DIAG_PROFILE: profile,
      },
    });
  } catch (error) {
    return `diagnostics failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Turns a failed start into one error that carries the child's exit, its output tail and any
 * platform diagnostics, and writes the same report to `.orchestra/logs/<reportName>`.
 */
function startFailure(
  error: unknown,
  reportName: string,
  sections: Record<string, string | undefined>,
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const report = Object.entries(sections)
    .map(
      ([title, body]) =>
        `--- ${title}\n${body === undefined || body === '' ? '(none)' : body.trimEnd()}`,
    )
    .join('\n');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, reportName), `${message}\n${report}\n`);
  return new Error(`${message}\n(report: .orchestra/logs/${reportName})\n${report}`, {
    cause: error,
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

export interface LaunchOptions {
  /**
   * A file whose first line answers the shell's folder picker (`VERDICT_E2E_PICK_FOLDER_FILE`,
   * honoured by the E2E build only): the hidden window could not show the native dialog.
   */
  pickFolderFile?: string;
}

/**
 * Starts the E2E build with a hidden window and connects the platform's page driver. The app
 * sees no `PLAYWRIGHT_BROWSERS_PATH`: its browser is the one in its own data directory, as in a
 * packaged install.
 */
export async function launchApp(dataDir: string, options: LaunchOptions = {}): Promise<RunningApp> {
  if (!existsSync(appBinary)) {
    throw new Error(`${appBinary} is missing: run \`pnpm test:e2e\` (it builds it first)`);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, VERDICT_E2E_DATA_DIR: dataDir };
  Reflect.deleteProperty(env, 'PLAYWRIGHT_BROWSERS_PATH');
  if (options.pickFolderFile !== undefined) {
    env['VERDICT_E2E_PICK_FOLDER_FILE'] = options.pickFolderFile;
  }

  if (process.platform === 'win32') {
    // A fresh WebView2 profile, so no stored permission decision can answer for the shell.
    const profile = mkdtempSync(join(tmpdir(), 'verdict-e2e-webview-'));
    const port = await freePort();
    // The shell hands the port and the profile to WebView2 itself: WebView2 150+ ignores the
    // `WEBVIEW2_*` environment overrides when the host runs elevated, as on hosted CI runners.
    const app = spawn(appBinary, [], {
      env: {
        ...env,
        VERDICT_E2E_CDP_PORT: String(port),
        VERDICT_E2E_WEBVIEW_DATA_DIR: profile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const output = captureOutput(app, 'e2e-app-windows.log');
    const exited = watchExit(app, 'the app');
    const endpoint = `http://127.0.0.1:${String(port)}`;
    const origin = 'http://tauri.localhost';
    let driver: CdpDriver;
    try {
      await waitFor(
        'the WebView2 debugging endpoint',
        async () => (await fetch(`${endpoint}/json/version`)).ok,
        (ok) => ok,
        90_000,
        exited,
      );
      driver = await CdpDriver.connect(endpoint, origin);
    } catch (error) {
      const failure = startFailure(error, 'e2e-diagnostics-windows.txt', {
        'app exit': exited() ?? 'still running',
        'webview2 state': windowsDiagnostics(app.pid, profile),
        'app output (tail)': output(),
      });
      await stopProcess(app);
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
      throw failure;
    }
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
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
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
  const output = captureOutput(tauriDriver, 'e2e-app-linux.log');
  const exited = watchExit(tauriDriver, 'tauri-driver');
  const endpoint = `http://127.0.0.1:${String(port)}`;
  let driver: WebDriverDriver;
  try {
    await waitFor(
      'tauri-driver',
      async () => (await fetch(`${endpoint}/status`)).ok,
      (ok) => ok,
      30_000,
      exited,
    );
    driver = await WebDriverDriver.connect(endpoint, appBinary);
  } catch (error) {
    const failure = startFailure(error, 'e2e-diagnostics-linux.txt', {
      'tauri-driver exit': exited() ?? 'still running',
      'tauri-driver and app output (tail)': output(),
    });
    await stopProcess(tauriDriver);
    throw failure;
  }
  return {
    driver,
    dataDir,
    origin: 'tauri://localhost',
    visibleWindows: () => undefined,
    stop: async () => {
      await driver.close().catch(() => undefined);
      await stopProcess(tauriDriver);
    },
  };
}
