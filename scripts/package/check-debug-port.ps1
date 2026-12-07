# The E2E-only control bypasses the startup sanitizer and receives the same WebView2
# environment flag as the installed app. It must open that port and serve /json/version.
# Elevated WebView2 ignores environment flags, so an elevated caller runs both probes in
# one least-privilege interactive task under the same user. If the task or the control
# cannot prove that the flag works, the result is inconclusive and fails CI.
#
# Usage: ./scripts/package/check-debug-port.ps1 -InstallDir <dir> -ControlExe <e2e-exe>

param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [string]$ControlExe,
  [ValidateRange(1, 65535)][int]$Port = 9339,
  [int]$TimeoutSeconds = 60,
  [switch]$LimitedSession
)

$ErrorActionPreference = 'Stop'

function Quote-Literal([string]$value) {
  return "'" + $value.Replace("'", "''") + "'"
}

function Invoke-LimitedCheck([string]$user) {
  $task = "VerdictWebView2-$([guid]::NewGuid())"
  $log = Join-Path $scratch 'task.log'
  $result = Join-Path $scratch 'task.result'
  $command = @"
`$ErrorActionPreference = 'Stop'
try {
  `$env:Path = $(Quote-Literal $env:Path)
  `$parameters = @{
    InstallDir = $(Quote-Literal $InstallDir)
    ControlExe = $(Quote-Literal $ControlExe)
    Port = $Port
    TimeoutSeconds = $TimeoutSeconds
    LimitedSession = `$true
  }
  & $(Quote-Literal $PSCommandPath) @parameters *> $(Quote-Literal $log)
  [IO.File]::WriteAllText($(Quote-Literal $result), '0')
} catch {
  `$_ | Out-String | Add-Content -LiteralPath $(Quote-Literal $log)
  [IO.File]::WriteAllText($(Quote-Literal $result), '1')
}
"@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  $action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'pwsh.exe') `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encoded"
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  try {
    Register-ScheduledTask -TaskName $task -Action $action -Principal $principal | Out-Null
    Start-ScheduledTask -TaskName $task
    $deadline = [DateTime]::UtcNow.AddSeconds(2 * $TimeoutSeconds + 35)
    while (!(Test-Path -LiteralPath $result) -and [DateTime]::UtcNow -lt $deadline) {
      Start-Sleep -Milliseconds 500
    }
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | Write-Host }
    if (!(Test-Path -LiteralPath $result)) { throw 'the limited task did not report a result' }
    if ([IO.File]::ReadAllText($result) -ne '0') { return $false }
    return $true
  } catch {
    throw "[debug-port] inconclusive: the limited task could not run the check. $_"
  } finally {
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  }
}

function Get-WebViews([int]$rootId) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  [void]$ids.Add($rootId)
  do {
    $count = $ids.Count
    foreach ($process in $all) {
      if ($ids.Contains([int]$process.ParentProcessId)) {
        [void]$ids.Add([int]$process.ProcessId)
      }
    }
  } while ($ids.Count -gt $count)
  $all | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $ids.Contains([int]$_.ProcessId) }
}

function Get-DebugListeners {
  Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -eq $Port }
}

function Start-Probe([string]$path, [bool]$control) {
  $start = [Diagnostics.ProcessStartInfo]::new($path)
  $start.UseShellExecute = $false
  $start.WindowStyle = 'Hidden'
  $start.WorkingDirectory = [IO.Path]::GetDirectoryName($path)
  $start.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = "--remote-debugging-port=$Port"
  $start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $scratch "profile-$control"
  foreach ($name in @('VERDICT_E2E_CDP_PORT', 'WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER')) {
    [void]$start.Environment.Remove($name)
  }
  if ($control) {
    $start.Environment['VERDICT_E2E_UNSANITIZED_WEBVIEW2'] = '1'
    $start.Environment['VERDICT_E2E_DATA_DIR'] = Join-Path $scratch 'control-data'
    $start.Environment['VERDICT_E2E_WEBVIEW_DATA_DIR'] = $start.Environment['WEBVIEW2_USER_DATA_FOLDER']
  }
  return [Diagnostics.Process]::Start($start)
}

function Stop-Probe($process) {
  if ($null -ne $process) {
    try {
      if (!$process.HasExited) { $process.Kill($true) }
      [void]$process.WaitForExit(5000)
    } finally {
      $process.Dispose()
    }
  }
}

function Test-DebugEndpoint {
  try {
    $version = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -NoProxy -TimeoutSec 2
    return $null -ne $version.webSocketDebuggerUrl
  } catch {
    return $false
  }
}

function Confirm-Control {
  $control = $null
  try {
    if (Get-DebugListeners) { throw "port $Port is in use before the control starts" }
    $control = Start-Probe $ControlExe $true
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline -and !$control.HasExited) {
      $webViews = @(Get-WebViews $control.Id)
      $ownedListeners = @(Get-DebugListeners | Where-Object { $_.OwningProcess -in $webViews.ProcessId })
      if ($ownedListeners.Count -gt 0 -and (Test-DebugEndpoint)) {
        Write-Host "[debug-port] control WebView2 opened port $Port and served /json/version"
        return
      }
      Start-Sleep -Milliseconds 500
    }
    throw "the unsanitized WebView2 did not serve /json/version on port $Port"
  } catch {
    throw "[debug-port] inconclusive: $_"
  } finally {
    Stop-Probe $control
  }
}

if (!$ControlExe -or !(Test-Path -LiteralPath $ControlExe -PathType Leaf)) {
  throw '[debug-port] inconclusive: the E2E WebView2 control executable is missing'
}
$ControlExe = (Resolve-Path -LiteralPath $ControlExe).Path
$InstallDir = (Resolve-Path -LiteralPath $InstallDir).Path
$exe = Join-Path $InstallDir 'verdict-desktop.exe'
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "[debug-port] no app at $exe" }

$scratch = [IO.Directory]::CreateTempSubdirectory('verdict-debug-port-').FullName
try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    if ($LimitedSession) { throw '[debug-port] inconclusive: the limited task is still elevated' }
    if (!(Invoke-LimitedCheck $identity.Name)) { throw '[debug-port] the limited check failed' }
    return
  }

  Confirm-Control
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  while ((Get-DebugListeners) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 200
  }
  if (Get-DebugListeners) { throw "[debug-port] inconclusive: control port $Port stayed open" }

  $app = Start-Probe $exe $false
  try {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $webViews = @()
    while ([DateTime]::UtcNow -lt $deadline -and !$app.HasExited) {
      $webViews = @(Get-WebViews $app.Id)
      if ($webViews.Count -gt 0) { break }
      Start-Sleep -Milliseconds 500
    }
    if ($app.HasExited -or $webViews.Count -eq 0) {
      throw '[debug-port] the installed app did not start WebView2'
    }
    Start-Sleep -Seconds 5
    $webViews = @(Get-WebViews $app.Id)
    if ($app.HasExited -or $webViews.Count -eq 0) {
      throw '[debug-port] the installed app or its WebView2 exited during the check'
    }
    if ($webViews | Where-Object { $_.CommandLine -match 'remote-debugging' }) {
      throw '[debug-port] the installed app passed a remote-debugging switch to WebView2'
    }
    if ((Get-DebugListeners) -or (Test-DebugEndpoint)) {
      throw "[debug-port] the requested debug port $Port opened while the installed app was running"
    }
    Write-Host '[debug-port] release-build check passed'
  } finally {
    Stop-Probe $app
  }
} finally {
  Remove-Item -LiteralPath $scratch -Force -Recurse -ErrorAction SilentlyContinue
}
