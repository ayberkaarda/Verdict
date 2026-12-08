# Release-build debugging port check (Windows).
#
# The installed app is started with a WebView2 remote-debugging port requested through the
# environment (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS); no port may open. Before that, an
# E2E-only control build that bypasses the startup sanitizer receives the same flag and must
# open the port and serve /json/version, which proves the flag is honoured on this machine.
# Anything that keeps either probe from proving its point is "inconclusive" and fails.
#
# Elevated WebView2 ignores environment flags, so both probes must run with a standard
# (non-admin) token. Run without elevation, the script probes directly. Run elevated (hosted
# CI runners are administrators with UAC disabled, so even a "limited" task keeps the full
# token), it:
#   1. creates a temporary local user with a random password, member of Users only;
#   2. copies this script and the control executable into a folder only that user,
#      Administrators and SYSTEM can open, and grants the user read access to the install;
#   3. runs pwsh as that user through a one-off scheduled task (password logon, limited run
#      level; the user gets its own profile, and WebView2 a writable data folder under it).
#      A scheduled task works from the runner's service session, where Start-Process
#      -Credential (CreateProcessWithLogonW) fails. The user is granted "log on as a batch job"
#      for the run. The task re-runs this script with -LimitedSession; that run refuses to
#      probe if its token is an administrator's or has a high integrity level;
#   4. always removes the task, the right and the grant, stops the user's processes, and
#      deletes the folder, the user and its profile.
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

function New-RandomPassword {
  $bytes = [byte[]]::new(24)
  [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  # Base64 of random bytes, plus one character of each class the password policy may require.
  return [Convert]::ToBase64String($bytes) + 'aZ7!'
}

# "Log on as a batch job", which a password-logon scheduled task needs; granted to the temporary
# user only for the run.
$BatchLogonRight = 'SeBatchLogonRight'

function Initialize-Lsa {
  if ('VerdictLsa' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class VerdictLsa {
  [StructLayout(LayoutKind.Sequential)]
  struct LsaUnicodeString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }

  [StructLayout(LayoutKind.Sequential)]
  struct LsaObjectAttributes {
    public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes;
    public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;
  }

  [DllImport("advapi32.dll")]
  static extern uint LsaOpenPolicy(IntPtr system, ref LsaObjectAttributes attributes, uint access, out IntPtr policy);
  [DllImport("advapi32.dll")]
  static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, LsaUnicodeString[] rights, uint count);
  [DllImport("advapi32.dll")]
  static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, bool allRights, LsaUnicodeString[] rights, uint count);
  [DllImport("advapi32.dll")]
  static extern uint LsaClose(IntPtr policy);
  [DllImport("advapi32.dll")]
  static extern int LsaNtStatusToWinError(uint status);

  const uint PolicyCreateAccount = 0x10;
  const uint PolicyLookupNames = 0x800;

  static void Check(uint status, string call) {
    if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status), call + " failed");
  }

  static void Change(string sidText, string right, bool add) {
    SecurityIdentifier sid = new SecurityIdentifier(sidText);
    byte[] binary = new byte[sid.BinaryLength];
    sid.GetBinaryForm(binary, 0);
    LsaObjectAttributes attributes = new LsaObjectAttributes();
    attributes.Length = Marshal.SizeOf(attributes);
    IntPtr policy;
    Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, PolicyCreateAccount | PolicyLookupNames, out policy), "LsaOpenPolicy");
    IntPtr buffer = add ? Marshal.StringToHGlobalUni(right) : IntPtr.Zero;
    try {
      if (add) {
        LsaUnicodeString name = new LsaUnicodeString();
        name.Buffer = buffer;
        name.Length = (ushort)(right.Length * 2);
        name.MaximumLength = (ushort)(right.Length * 2 + 2);
        LsaUnicodeString[] rights = new LsaUnicodeString[] { name };
        Check(LsaAddAccountRights(policy, binary, rights, 1), "LsaAddAccountRights");
      } else {
        // Every right of the account, and the account object itself.
        Check(LsaRemoveAccountRights(policy, binary, true, null, 0), "LsaRemoveAccountRights");
      }
    } finally {
      if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
      LsaClose(policy);
    }
  }

  public static void Grant(string sid, string right) { Change(sid, right, true); }
  public static void RevokeAll(string sid) { Change(sid, null, false); }
}
'@
}

function Invoke-AsStandardUser {
  $computer = $env:COMPUTERNAME
  $name = 'vdprobe' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  $password = New-RandomPassword
  $shared = Join-Path $env:ProgramData "verdict-debug-port-$([guid]::NewGuid().ToString('N'))"
  $machine = [ADSI]"WinNT://$computer,computer"
  $created = $false
  $sid = $null
  $granted = $false
  $log = $null
  $rightGranted = $false
  $task = "VerdictDebugPort-$([guid]::NewGuid().ToString('N'))"
  $registered = $false
  try {
    $user = $machine.Create('User', $name)
    $user.SetPassword($password)
    $user.Put('Description', 'Temporary account for the WebView2 debugging port check')
    $user.SetInfo()
    $created = $true
    $sid = ([Security.Principal.NTAccount]::new($computer, $name)).Translate(
      [Security.Principal.SecurityIdentifier]).Value
    $usersGroup = ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')).Translate(
      [Security.Principal.NTAccount]).Value.Split('\')[-1]
    try {
      ([ADSI]"WinNT://$computer/$usersGroup,group").Add("WinNT://$computer/$name,user")
    } catch {
      # 0x80070562: already a member (new local users usually join Users on creation).
      if ($_.Exception.InnerException.HResult -ne -2147023518 -and
        $_.Exception.HResult -ne -2147023518) { throw }
    }

    # A folder for the copied script, the control and the result, closed to other users.
    New-Item -ItemType Directory -Path $shared | Out-Null
    & icacls $shared /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' `
      "*${sid}:(OI)(CI)M" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls could not protect $shared" }
    $scriptCopy = Join-Path $shared 'check-debug-port.ps1'
    Copy-Item -LiteralPath $PSCommandPath -Destination $scriptCopy
    $controlDir = Join-Path $shared 'control'
    New-Item -ItemType Directory -Path $controlDir | Out-Null
    $control = Join-Path $controlDir ([IO.Path]::GetFileName($ControlExe))
    Copy-Item -LiteralPath $ControlExe -Destination $control
    Get-ChildItem -LiteralPath ([IO.Path]::GetDirectoryName($ControlExe)) -Filter '*.dll' -File |
      Copy-Item -Destination $controlDir
    & icacls $InstallDir /grant "*${sid}:(OI)(CI)RX" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls could not grant read access to $InstallDir" }
    $granted = $true

    $log = Join-Path $shared 'run.log'
    $result = Join-Path $shared 'run.result'
    $launcher = Join-Path $shared 'run.ps1'
    # Point the profile folders at the user's own, whatever the task's environment holds.
    $command = @"
`$ErrorActionPreference = 'Stop'
try {
  `$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
  `$env:APPDATA = [Environment]::GetFolderPath('ApplicationData')
  `$env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData')
  `$env:TEMP = Join-Path `$env:LOCALAPPDATA 'Temp'
  `$env:TMP = `$env:TEMP
  New-Item -ItemType Directory -Force -Path `$env:TEMP | Out-Null
  `$parameters = @{
    InstallDir = $(Quote-Literal $InstallDir)
    ControlExe = $(Quote-Literal $control)
    Port = $Port
    TimeoutSeconds = $TimeoutSeconds
    LimitedSession = `$true
  }
  & $(Quote-Literal $scriptCopy) @parameters *> $(Quote-Literal $log)
  [IO.File]::WriteAllText($(Quote-Literal $result), '0')
} catch {
  `$_ | Out-String | Add-Content -LiteralPath $(Quote-Literal $log)
  [IO.File]::WriteAllText($(Quote-Literal $result), '1')
}
"@
    Set-Content -LiteralPath $launcher -Value $command -Encoding utf8

    $null = Initialize-Lsa
    [void][VerdictLsa]::Grant($sid, $BatchLogonRight)
    $rightGranted = $true

    $budget = 2 * $TimeoutSeconds + 35
    $action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'pwsh.exe') `
      -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$launcher`"" `
      -WorkingDirectory $shared
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -ExecutionTimeLimit (New-TimeSpan -Seconds ($budget + 30)) -MultipleInstances IgnoreNew -Hidden
    Register-ScheduledTask -TaskName $task -Action $action -Settings $settings `
      -User "$computer\$name" -Password $password -RunLevel Limited | Out-Null
    $registered = $true
    $null = Start-ScheduledTask -TaskName $task

    # The result file is the run's last act; a task that ends without one has failed.
    $launchedAt = [DateTime]::UtcNow
    $deadline = $launchedAt.AddSeconds($budget)
    $started = $false
    $endedAt = $null
    while (!(Test-Path -LiteralPath $result)) {
      if ([DateTime]::UtcNow -gt $deadline) { throw 'the standard-user run did not finish in time' }
      $state = (Get-ScheduledTask -TaskName $task).State
      if ($state -eq 'Running') {
        $started = $true
      } elseif ($started -and $null -eq $endedAt) {
        $endedAt = [DateTime]::UtcNow
      }
      if ($null -ne $endedAt -and [DateTime]::UtcNow -gt $endedAt.AddSeconds(5)) {
        $code = (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult
        throw ('the standard-user task ended without a result (last result 0x{0:X8})' -f $code)
      }
      if (!$started -and [DateTime]::UtcNow -gt $launchedAt.AddSeconds(30)) {
        $code = (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult
        if ($code -ne 0x41303 -and $code -ne 0x41325) {
          # Not "has not yet run" or "queued": the task could not start (logon refused, ...).
          throw ('the standard-user task did not start (last result 0x{0:X8})' -f $code)
        }
      }
      Start-Sleep -Milliseconds 500
    }
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | Write-Host }
    # Reported through a script variable: COM and P/Invoke calls above can write to the pipeline.
    $script:StandardUserPassed = [IO.File]::ReadAllText($result).Trim() -eq '0'
  } catch {
    if ($log -and (Test-Path -LiteralPath $log)) {
      Get-Content -LiteralPath $log | Write-Host
    }
    throw "[debug-port] inconclusive: the standard-user run could not complete. $_"
  } finally {
    if ($registered) {
      Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    }
    if ($created) {
      # Anything the run left behind (a probe, WebView2) holds the profile open.
      Get-Process -IncludeUserName -ErrorAction SilentlyContinue |
        Where-Object { $_.UserName -eq "$computer\$name" } |
        Stop-Process -Force -ErrorAction SilentlyContinue
    }
    if ($rightGranted) {
      try {
        [void][VerdictLsa]::RevokeAll($sid)
      } catch {
        Write-Warning "could not revoke the rights of the temporary user ${name}: $_"
      }
    }
    if ($granted) { & icacls $InstallDir /remove:g "*$sid" /Q | Out-Null }
    Remove-Item -LiteralPath $shared -Force -Recurse -ErrorAction SilentlyContinue
    if ($created) {
      try {
        $machine.Delete('User', $name)
      } catch {
        Write-Warning "could not delete the temporary user ${name}: $_"
      }
    }
    if ($null -ne $sid) {
      Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue |
        Remove-CimInstance -ErrorAction SilentlyContinue
    }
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
  if ($LimitedSession) {
    # Medium (S-1-16-8192) or lower: a high or system integrity label means an elevated token.
    $labels = @($identity.Groups | ForEach-Object { $_.Value } | Where-Object { $_ -match '^S-1-16-' })
    $labels += @(& "$env:SystemRoot\System32\whoami.exe" /groups /fo csv /nh |
        Select-String -Pattern 'S-1-16-\d+' -AllMatches | ForEach-Object { $_.Matches.Value })
    if ($labels | Where-Object { [int64]$_.Substring(7) -ge 12288 }) {
      throw '[debug-port] inconclusive: the standard-user run has a high integrity token'
    }
    if ($labels.Count -eq 0) {
      throw '[debug-port] inconclusive: the standard-user run could not read its integrity level'
    }
  }
  if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    if ($LimitedSession) {
      throw '[debug-port] inconclusive: the standard-user run still has an administrator token'
    }
    # Fail closed: only an explicit pass written by the standard-user run counts.
    $script:StandardUserPassed = $false
    $null = Invoke-AsStandardUser
    if ($script:StandardUserPassed -isnot [bool] -or !$script:StandardUserPassed) {
      throw '[debug-port] the standard-user check failed'
    }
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
