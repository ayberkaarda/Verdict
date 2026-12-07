# Release-build check (SPEC 4.3): the installed app passes no debugging flag to WebView2 and opens
# no debugging port, even when WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS requests one.
#
# Starts the installed app with the variable set, waits until its WebView2 processes are up,
# then asserts that none of them carries a remote-debugging switch and that nothing listens on
# the requested port. Administrator-set WebView2 registry policy is outside the app's control
# and not covered here. Meant for a CI runner: the app window is shown while it runs.
#
# Usage: ./scripts/package/check-debug-port.ps1 -InstallDir <dir> [-Port 9339]

param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [int]$Port = 9339,
  [int]$TimeoutSeconds = 90
)

$ErrorActionPreference = 'Stop'

function Fail([string]$message) {
  Write-Host "[debug-port] error: $message"
  exit 1
}

$exe = Get-ChildItem -Path $InstallDir -Filter '*.exe' -File |
  Where-Object { $_.Name -notin @('node.exe', 'uninstall.exe') } |
  Select-Object -First 1
if ($null -eq $exe) { Fail "no app executable in $InstallDir" }

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  Fail "port $Port is already in use before the app starts"
}

$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
$app = Start-Process -FilePath $exe.FullName -PassThru
Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
Write-Host "[debug-port] started $($exe.Name) (pid $($app.Id)) with a debugging port requested"

function Get-Descendants([int]$rootId) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  [void]$ids.Add($rootId)
  $grew = $true
  while ($grew) {
    $grew = $false
    foreach ($process in $all) {
      if ($ids.Contains([int]$process.ParentProcessId) -and $ids.Add([int]$process.ProcessId)) {
        $grew = $true
      }
    }
  }
  $all | Where-Object { $ids.Contains([int]$_.ProcessId) -and $_.ProcessId -ne $rootId }
}

try {
  # The positive control: the app's own WebView2 browser process must exist, otherwise the check
  # below would pass vacuously.
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $webviews = @()
  while ((Get-Date) -lt $deadline) {
    if ($app.HasExited) { Fail "the app exited with code $($app.ExitCode)" }
    $webviews = @(Get-Descendants $app.Id | Where-Object { $_.Name -eq 'msedgewebview2.exe' })
    if ($webviews.Count -gt 0) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($webviews.Count -eq 0) { Fail "no WebView2 process appeared within $TimeoutSeconds s" }
  # Give the browser process time to open a port if it were going to.
  Start-Sleep -Seconds 5
  if ($app.HasExited) { Fail "the app exited with code $($app.ExitCode)" }

  $descendants = @(Get-Descendants $app.Id)
  Write-Host "[debug-port] $($descendants.Count) descendant processes, $(@($descendants | Where-Object { $_.Name -eq 'msedgewebview2.exe' }).Count) WebView2"
  $flagged = @($descendants | Where-Object { $_.CommandLine -match 'remote-debugging' })
  if ($flagged.Count -gt 0) {
    $flagged | ForEach-Object { Write-Host "  $($_.ProcessId): $($_.CommandLine)" }
    Fail 'a WebView2 process was started with a remote-debugging switch'
  }
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    Fail "something listens on the requested debugging port $Port"
  }
  try {
    Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 3 -UseBasicParsing | Out-Null
    Fail "the debugging endpoint on port $Port answered"
  } catch {
    Write-Host "[debug-port] no debugging endpoint on port $Port"
  }
  Write-Host '[debug-port] release-build check passed'
} finally {
  if (-not $app.HasExited) {
    & "$env:SystemRoot\System32\taskkill.exe" /pid $app.Id /T /F | Out-Null
  }
}
